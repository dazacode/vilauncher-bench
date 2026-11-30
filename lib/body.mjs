// Reads a submission from an issue body as GitHub's issue form writes it:
//
//   ### Payload
//
//   ```json
//   {...}
//   ```
//
//   ### Log file (optional)
//
//   [vilauncher-bench.log](https://github.com/user-attachments/files/1/vilauncher-bench.log)
//
//   ### Public submission
//
//   - [X] I understand ...
//
// The payload may instead be a fenced block opened with ```json bench-v1 anywhere in the body.

export const LABELS = {
  payload: 'Payload',
  log: 'Log file (optional)',
  ack: 'Public submission',
};

const NO_RESPONSE = '_No response_';
const KNOWN = new Set(Object.values(LABELS));

/** label -> text of every known form section, in the body as given. */
export function sections(body) {
  const out = new Map();
  let current = null;
  let lines = [];
  const flush = () => {
    if (current !== null && !out.has(current)) out.set(current, lines.join('\n').trim());
  };
  for (const line of String(body ?? '').split(/\r?\n/)) {
    const header = /^###\s+(.+?)\s*$/.exec(line);
    if (header && KNOWN.has(header[1])) {
      flush();
      current = header[1];
      lines = [];
    } else if (current !== null) {
      lines.push(line);
    }
  }
  flush();
  return out;
}

const unfence = (text) => {
  const fenced = /^```[^\n]*\n([\s\S]*?)\n?```$/.exec(text.trim());
  return (fenced ? fenced[1] : text).trim();
};

/** The payload text, or null when the body has none. */
export function payloadText(body) {
  const field = sections(body).get(LABELS.payload);
  if (field && field !== NO_RESPONSE) {
    const text = unfence(field);
    if (text) return text;
  }
  const block = /```json[ \t]+bench-v1[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```/.exec(String(body ?? ''));
  return block ? block[1].trim() || null : null;
}

/** Whether the public-submission box is ticked. */
export function acknowledged(body) {
  const field = sections(body).get(LABELS.ack);
  return Boolean(field && /^\s*-\s*\[[xX]\]/m.test(field));
}

export const ATTACHMENT_PREFIXES = [
  'https://github.com/user-attachments/files/',
  'https://github.com/user-attachments/assets/',
];

/**
 * The log field: { text, urls, foreign } where `urls` are attachment links, `foreign` counts
 * links anywhere else, and `text` is whatever else was typed or pasted (scanned too).
 */
export function logField(body) {
  const field = sections(body).get(LABELS.log);
  if (!field || field === NO_RESPONSE) return { text: '', urls: [], foreign: 0 };
  const urls = [];
  let foreign = 0;
  for (const match of field.matchAll(/\bhttps?:\/\/[^\s)\]>"'`]+/g)) {
    const url = match[0];
    if (ATTACHMENT_PREFIXES.some((prefix) => url.startsWith(prefix))) {
      if (!urls.includes(url)) urls.push(url);
    } else {
      foreign += 1;
    }
  }
  return { text: field, urls, foreign };
}
