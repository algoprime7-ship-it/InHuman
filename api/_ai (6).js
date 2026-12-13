// Shared AI caller for /api/ask and /api/analyze
// Files starting with "_" are not public routes on Vercel.

function cleanHistory(history) {
  const out = [];
  (Array.isArray(history) ? history : []).slice(-12).forEach((m) => {
    if (!m || !m.text) return;
    const role = m.role === 'user' ? 'user' : 'assistant';
    if (out.length && out[out.length - 1].role === role) {
      out[out.length - 1].text += '\n' + m.text;
    } else {
      out.push({ role, text: String(m.text).slice(0, 2000) });
    }
  });
  while (out.length && out[0].role !== 'user') out.shift();
  if (out.length && out[out.length - 1].role === 'user') out.pop();
  return out;
}

function pickProvider(keys = {}) {
  const user = {
    gemini: keys.gemini && String(keys.gemini).trim(),
    claude: keys.claude && String(keys.claude).trim(),
    openai: keys.openai && String(keys.openai).trim()
  };

  const pref = String(keys.preferred || '').toLowerCase();
  if (pref && user[pref]) return { name: pref, key: user[pref] };

  for (const n of ['gemini', 'claude', 'openai']) {
    if (user[n]) return { name: n, key: user[n] };
  }

  if (process.env.GEMINI_API_KEY)
    return { name: 'gemini', key: process.env.GEMINI_API_KEY };

  if (process.env.ANTHROPIC_API_KEY)
    return { name: 'claude', key: process.env.ANTHROPIC_API_KEY };

  if (process.env.OPENAI_API_KEY)
    return { name: 'openai', key: process.env.OPENAI_API_KEY };

  return null;
}

// Model names change often: try a few current ones in order. GEMINI_MODEL in Vercel can force one.
const GEMINI_MODELS = (fast) =>
  [process.env.GEMINI_MODEL]
    .concat(
      fast
        ? ['gemini-3.5-flash-lite', 'gemini-3.6-flash', 'gemini-3.1-flash-lite', 'gemini-3.5-flash', 'gemini-flash-lite-latest', 'gemini-flash-latest']
        : ['gemini-3.6-flash', 'gemini-3.5-flash', 'gemini-3.5-flash-lite', 'gemini-3.8-flash', 'gemini-flash-latest', 'gemini-3.1-flash-lite']
    )
    .filter((m, i, a) => m && a.indexOf(m) === i);

function thinkingFor(model) {
  if (/lite/.test(model)) return null;
  if (/2\.5/.test(model)) return { thinkingBudget: 0 };
  return { thinkingLevel: 'low' };
}

async function geminiOnce(model, key, system, contents, search, maxTokens) {
  const thinking = thinkingFor(model);

  const r = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': key
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents,
        ...(search ? { tools: [{ google_search: {} }] } : {}),
        generationConfig: {
          maxOutputTokens: maxTokens,
          ...(thinking ? { thinkingConfig: thinking } : {})
        }
      })
    }
  );

  const d = await r.json().catch(() => ({}));

  if (!r.ok) {
    const e = new Error(
      `Gemini ${model}: ${
        (d.error && d.error.message) || 'HTTP ' + r.status
      }`
    );
    e.status = r.status;
    throw e;
  }

  const parts =
    (d.candidates &&
      d.candidates[0] &&
      d.candidates[0].content &&
      d.candidates[0].content.parts) ||
    [];

  const text = parts
    .filter((p) => !p.thought)
    .map((p) => p.text || '')
    .join('');

  if (!text.trim()) throw new Error(`Gemini ${model}: empty answer`);

  return text;
}

async function gemini(
  key,
  system,
  history,
  message,
  search,
  maxTokens,
  fast = true,
  image = null
) {
  const contents = history.map((m) => ({
    role: m.role === 'user' ? 'user' : 'model',
    parts: [{ text: m.text }]
  }));

  contents.push({
    role: 'user',
    parts: (image
      ? [{ inline_data: { mime_type: image.mime, data: image.data } }]
      : []
    ).concat([{ text: message }])
  });

  let lastErr;
  const tried = [];

  for (const model of GEMINI_MODELS(fast)) {
    try {
      return await geminiOnce(
        model,
        key,
        system,
        contents,
        search,
        Math.max(maxTokens, 1024)
      );
    } catch (e) {
      lastErr = e;
      tried.push(`${model}: ${String(e.message || e).slice(0, 160)}`);

      if (e.status === 400 && /api key/i.test(e.message)) throw e;
      if (e.status === 401 || e.status === 403) throw e;
    }
  }

  // show every model's error, so /api/ask?test=1 tells us exactly what failed
  const all = new Error(tried.join(' || '));
  all.status = lastErr && lastErr.status;
  throw all;
}

async function claude(
  key,
  system,
  history,
  message,
  search,
  maxTokens,
  _fast,
  image = null
) {
  const model = process.env.CLAUDE_MODEL || 'claude-haiku-5-5';

  const messages = history.map((m) => ({
    role: m.role,
    content: m.text
  }));

  messages.push({
    role: 'user',
    content: image
      ? [
          {
            type: 'image',
            source: {
              type: 'base64',
              media_type: image.mime,
              data: image.data
            }
          },
          { type: 'text', text: message }
        ]
      : message
  });

  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': key,
      'anthropic-version': '2023-06-01'
    },
    body: JSON.stringify({
      model,
      max_tokens: maxTokens,
      system,
      messages,
      ...(search
        ? {
            tools: [
              {
                type: 'web_search_20250305',
                name: 'web_search',
                max_uses: 3
              }
            ]
          }
        : {})
    })
  });

  const d = await r.json();

  if (!r.ok) {
    throw new Error(
      (d.error && d.error.message) || `Claude HTTP ${r.status}`
    );
  }

  return (d.content || [])
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('');
}

async function openai(
  key,
  system,
  history,
  message,
  _search,
  maxTokens,
  _fast,
  image = null
) {
  const model = process.env.OPENAI_MODEL || 'gpt-4o-mini';

  const messages = [
    { role: 'system', content: system }
  ]
    .concat(
      history.map((m) => ({
        role: m.role,
        content: m.text
      }))
    )
    .concat([
      {
        role: 'user',
        content: image
          ? [
              {
                type: 'image_url',
                image_url: {
                  url: `data:${image.mime};base64,${image.data}`
                }
              },
              { type: 'text', text: message }
            ]
          : message
      }
    ]);

  const r = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${key}`
    },
    body: JSON.stringify({
      model,
      messages,
      max_tokens: maxTokens
    })
  });

  const d = await r.json();

  if (!r.ok) {
    throw new Error(
      (d.error && d.error.message) || `OpenAI HTTP ${r.status}`
    );
  }

  return (
    (d.choices &&
      d.choices[0] &&
      d.choices[0].message &&
      d.choices[0].message.content) ||
    ''
  );
}

const CALLERS = { gemini, claude, openai };

function providerList(keys = {}, adminKeys = {}) {
  const list = [];

  const add = (name, key) => {
    if (key && !list.some((p) => p.key === key)) {
      list.push({ name, key: String(key).trim() });
    }
  };

  const pref = String(keys.preferred || '').toLowerCase();

  if (pref && keys[pref]) add(pref, keys[pref]);

  ['gemini', 'claude', 'openai'].forEach((n) =>
    add(n, keys[n])
  );

  add('gemini', process.env.GEMINI_API_KEY);
  add('claude', process.env.ANTHROPIC_API_KEY);
  add('openai', process.env.OPENAI_API_KEY);

  ['gemini', 'claude', 'openai'].forEach((n) =>
    add(n, adminKeys && adminKeys[n])
  );

  return list;
}

async function callAI({
  system,
  history,
  message,
  keys,
  adminKeys,
  search = true,
  maxTokens = 800,
  fast = true,
  image = null
}) {
  const providers = providerList(keys || {}, adminKeys || {});

  if (!providers.length) {
    const e = new Error('NO_KEY');
    e.code = 'NO_KEY';
    throw e;
  }

  const h = cleanHistory(history);
  const errors = [];

  for (const p of providers) {
    try {
      return await CALLERS[p.name](
        p.key,
        system,
        h,
        message,
        search,
        maxTokens,
        fast,
        image
      );
    } catch (e) {
      errors.push(e.message);

      if (search) {
        try {
          return await CALLERS[p.name](
            p.key,
            system,
            h,
            message,
            false,
            maxTokens,
            fast,
            image
          );
        } catch (e2) {
          errors.push(e2.message);
        }
      }
    }
  }

  throw new Error(errors.join(' | ').slice(0, 600));
}

function needsSearch(message) {
  // Only real "look it up" topics. Words like "now", "game", "update" or "live" are too common in
  // chat and made every answer wait for a slow Google search.
  return /\b(news|today|tonight|yesterday|tomorrow|this (week|month|year)|last (week|month|night)|latest|currently|right now|recently|new (video|videos|song|album|episode|release)|weather|forecast|temperature|score|standings|fixture|share price|stock price|crypto|bitcoin|btc|xauusd|exchange rate|election|president|ceo|trending|202[4-9])\b/i.test(
    message || ''
  );
}

function parseJsonReply(text) {
  const t = (text || '').trim();
  const start = t.indexOf('{');
  const end = t.lastIndexOf('}');

  if (start >= 0 && end > start) {
    try {
      return JSON.parse(t.slice(start, end + 1));
    } catch (e) {}
  }

  return null;
}

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type'
  );
}

function readBody(req) {
  let body = req.body || {};

  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch (e) {
      body = {};
    }
  }

  return body;
}

module.exports = {
  callAI,
  parseJsonReply,
  pickProvider,
  providerList,
  needsSearch,
  cors,
  readBody
};
