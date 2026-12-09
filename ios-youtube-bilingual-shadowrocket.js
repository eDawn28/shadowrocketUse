const TARGET_LANGUAGE = "zh-Hans";
const FETCH_HEADER = "X-ClashCloud-Caption-Fetch";
const CAPTION_URL = /^https:\/\/www\.youtube\.com\/api\/timedtext\?([^#]+)$/;
const TRANSLATE_URL = "https://translate.googleapis.com/translate_a/t?client=gtx&tl=zh-CN";
const CAPTION_TIMEOUT_MS = 4500;
const NATIVE_TIMEOUT_MS = 1500;
const MAX_TEXT_BATCHES = 3;

function getHeader(headers, name) {
  const key = Object.keys(headers).find((header) => header.toLowerCase() === name.toLowerCase());
  return key && headers[key];
}

function getCaptionRequest(url, headers) {
  const match = CAPTION_URL.exec(url);
  if (!match || getHeader(headers, FETCH_HEADER)) {
    return null;
  }

  const query = match[1].split("&");
  const language = query.find((part) => part.startsWith("lang="));
  const translation = query.find((part) => part.startsWith("tlang="));
  if (!language || /^lang=zh(?:[-_]|$)/i.test(language)) {
    return null;
  }
  if (translation && !/^tlang=zh(?:-hans|-cn)?$/i.test(translation)) {
    return null;
  }

  // 保留原查询参数的顺序与编码，避免改动播放器生成的字幕地址。
  const otherUrl = translation
    ? url.slice(0, url.indexOf("?") + 1) + query.filter((part) => part !== translation).join("&")
    : `${url}&tlang=${TARGET_LANGUAGE}`;
  const sourceLanguage = /^lang=([a-z]{2,3})(?:[-_][a-z0-9-]+)?$/i.exec(language)?.[1].toLowerCase() || "auto";
  return { otherUrl, isTranslation: Boolean(translation), sourceLanguage };
}

function statusCode(response) {
  const status = response.statusCode ?? response.status;
  const match = /(?:^|\s)([1-5]\d\d)(?:\s|$)/.exec(String(status));
  return match ? Number(match[1]) : null;
}

function captionFormat(body) {
  if (typeof body !== "string") {
    return null;
  }
  const start = body.trimStart();
  if (start.startsWith("{")) {
    return "json3";
  }
  if (/^(?:<\?xml[^>]*\?>\s*)?<(?:timedtext|transcript)(?:\s|>)/.test(start)) {
    return "xml";
  }
  if (/^WEBVTT(?:\s|$)/.test(start)) {
    return "vtt";
  }
  return null;
}

function addCue(cues, time, text) {
  if (!Number.isFinite(time) || !text.trim()) {
    return;
  }
  if (!cues.has(time)) {
    cues.set(time, []);
  }
  cues.get(time).push(text.trim());
}

function captionText(segments) {
  return segments.map((segment) => segment.utf8 || "").join("");
}

function normalizeCaptionText(text) {
  return joinCaptionLines(text).replace(/\s+/g, " ").trim();
}

function canReflowCaption(text) {
  // 保留带说话人符号、音效或歌词标记的原文分行。
  return /[\r\n]/.test(text) && !/^[ \t]*(?:[-–—][ \t]|>>|&gt;&gt;|\[|[♪♫])/m.test(text);
}

function joinCaptionLines(text) {
  // 中日文在连续文字或全角标点之间换行时，合并后无需补空格。
  const unspacedCharacter = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}、。！？…；：，（）「」『』]/u;
  return text.replace(/[ \t]*[\r\n]+[ \t\r\n]*/g, (lineBreak, offset) => {
    const before = text[offset - 1] || "";
    const after = text[offset + lineBreak.length] || "";
    return unspacedCharacter.test(before) && unspacedCharacter.test(after) ? "" : " ";
  });
}

function mapJsonCaptions(original, translate) {
  const track = JSON.parse(original);
  if (!Array.isArray(track.events)) {
    return null;
  }

  let changed = false;
  for (const event of track.events) {
    if (!Array.isArray(event?.segs)) {
      continue;
    }
    const originalText = captionText(event.segs);
    const text = normalizeCaptionText(originalText);
    if (!text) {
      continue;
    }
    const translation = translate(event.tStartMs, text);
    if (!translation || translation === text) {
      continue;
    }
    if (canReflowCaption(originalText)) {
      for (const segment of event.segs) {
        if (typeof segment.utf8 === "string") {
          segment.utf8 = joinCaptionLines(segment.utf8);
        }
      }
    }
    const separator = captionText(event.segs).endsWith("\n") ? "" : "\n";
    event.segs.push({ utf8: `${separator}${translation}` });
    changed = true;
  }
  return changed ? JSON.stringify(track) : null;
}

function xmlCueTime(tag, attributes) {
  const start = tag === "p"
    ? /(?:^|\s)t\s*=\s*["'](\d+)["']/.exec(attributes)
    : /(?:^|\s)start\s*=\s*["'](\d+(?:\.\d+)?)["']/.exec(attributes);
  if (!start) {
    return NaN;
  }
  return Math.round(Number(start[1]) * (tag === "p" ? 1 : 1000));
}

function captionMarkupLines(body) {
  // 保留转义实体，避免把译文中的尖括号、& 等符号写成标记。
  return body.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]*>/g, "");
}

function reflowCaptionMarkup(body, lines) {
  if (!canReflowCaption(lines) || /<v[ \t]/i.test(body)) {
    return body;
  }
  return body.replace(/<[^>]*>|[^<]+/g, (part) => {
    if (/^<br\s*\/?>$/i.test(part)) {
      return " ";
    }
    return part.startsWith("<") ? part : joinCaptionLines(part);
  });
}

function mapXmlCaptions(original, translate) {
  const cuePattern = /(<(p|text)\b([^>]*)>)([\s\S]*?)(<\/\2\s*>)/g;
  const merged = original.replace(cuePattern, (cue, open, tag, attributes, body, close) => {
    const lines = captionMarkupLines(body);
    const text = normalizeCaptionText(lines);
    if (!text) {
      return cue;
    }
    const translation = translate(xmlCueTime(tag, attributes), text);
    return translation && translation !== text ? `${open}${reflowCaptionMarkup(body, lines)}\n${translation}${close}` : cue;
  });
  return merged === original ? null : merged;
}

function getVttCue(block) {
  if (/^(?:WEBVTT|NOTE|STYLE|REGION)(?:\s|$)/.test(block)) {
    return null;
  }
  const cue = /^(?:[^\r\n]+\r?\n)?((?:\d{2,}:)?\d{2}:\d{2}\.\d{3})[ \t]+-->[^\r\n]*(\r?\n)([\s\S]*)$/.exec(block);
  if (!cue) {
    return null;
  }
  const seconds = cue[1].split(":").reduce((time, part) => time * 60 + Number(part), 0);
  return { time: Math.round(seconds * 1000), newline: cue[2], body: cue[3] };
}

function mapVttCaptions(original, translate) {
  const separator = /((?:\r?\n[ \t]*){2,})/;
  const merged = original.split(separator).map((block) => {
    const cue = getVttCue(block);
    if (!cue) {
      return block;
    }
    const lines = captionMarkupLines(cue.body);
    const text = normalizeCaptionText(lines);
    if (!text) {
      return block;
    }
    const translation = translate(cue.time, text);
    if (!translation || translation === text) {
      return block;
    }
    const trailing = cue.body.endsWith(cue.newline) ? cue.newline : "";
    const head = block.slice(0, block.length - cue.body.length);
    const body = trailing ? cue.body.slice(0, -trailing.length) : cue.body;
    const content = head + reflowCaptionMarkup(body, lines);
    return `${content}${cue.newline}${translation}${trailing}`;
  }).join("");
  return merged === original ? null : merged;
}

const captionMappers = { json3: mapJsonCaptions, xml: mapXmlCaptions, vtt: mapVttCaptions };

function mergeNativeCaptions(original, translated, mapCaptions) {
  const translations = new Map();
  mapCaptions(translated, (time, text) => addCue(translations, time, text));
  // 只按相同的起始时间配对，跳过无法确认对应关系的字幕。
  return mapCaptions(original, (time) => translations.get(time)?.shift());
}

function decodeCaptionText(text) {
  const entities = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", lrm: "", rlm: "" };
  return text.replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos|nbsp|lrm|rlm);/gi, (raw, body) => {
    if (body[0] !== "#") {
      return entities[body.toLowerCase()];
    }
    const number = body[1].toLowerCase() === "x" ? Number.parseInt(body.slice(2), 16) : Number(body.slice(1));
    return number > 0 && number <= 0x10ffff ? String.fromCodePoint(number) : raw;
  });
}

function escapeCaptionText(text) {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function getTextBatches(original, mapCaptions, plainText) {
  const texts = new Set();
  mapCaptions(original, (_time, text) => { texts.add(plainText(text)); });

  const batches = [];
  let batch = [];
  let chars = 0;
  // 限制一次字幕响应会发出的请求量，未处理的部分仍可显示原文。
  for (const text of texts) {
    if (!text || text.length > 4000) {
      continue;
    }
    if (batch.length === 80 || chars + text.length > 4000) {
      batches.push(batch);
      if (batches.length === MAX_TEXT_BATCHES) {
        return batches;
      }
      batch = [];
      chars = 0;
    }
    batch.push(text);
    chars += text.length;
  }
  if (batch.length) {
    batches.push(batch);
  }
  return batches;
}

function requestTextTranslation(batch, language, callback) {
  const body = batch.map((text) => `q=${encodeURIComponent(text)}`).join("&");
  $httpClient.post({
    url: `${TRANSLATE_URL}&sl=${language}`,
    headers: { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8" },
    body,
    timeout: 3,
  }, (error, response, data) => {
    const status = response ? statusCode(response) : null;
    if (error || !response || (status !== null && status !== 200)) {
      callback(null, status === null ? "请求失败" : `HTTP ${status}`);
      return;
    }
    let values;
    try {
      values = JSON.parse(data);
    } catch {
      callback(null, "响应解析失败");
      return;
    }
    if (!Array.isArray(values) || values.length !== batch.length) {
      callback(null, "返回数量不一致");
      return;
    }
    // 源语言使用 auto 时，每项额外包含检测到的语言。
    callback(values.map((value) => Array.isArray(value) ? value[0] : value));
  });
}

function handleResponse() {
  const originalBody = $response.body;
  const requestHeaders = $request.headers || {};
  const request = getCaptionRequest($request.url, requestHeaders);
  if (!request) {
    $done({});
    return;
  }

  const headers = { [FETCH_HEADER]: "1" };
  for (const name of ["User-Agent", "Accept-Language", "X-YouTube-Client-Name", "X-YouTube-Client-Version"]) {
    const value = getHeader(requestHeaders, name);
    if (value) {
      headers[name] = value;
    }
  }

  let finished = false;
  let deadline;
  let nativeDeadline;
  let waitingForNative = true;
  let finishTextTranslation;
  function finish(body, message) {
    if (finished) {
      return;
    }
    finished = true;
    if (deadline !== undefined) {
      clearTimeout(deadline);
    }
    if (nativeDeadline !== undefined) {
      clearTimeout(nativeDeadline);
    }
    console.log(`ClashCloud YouTube 字幕：${message}${body ? "" : "，保留播放器原字幕"}`);
    $done(body ? { body } : {});
  }

  const status = statusCode($response);
  if (status !== null && (status < 200 || status >= 300)) {
    finish(null, `播放器字幕响应 HTTP ${status}`);
    return;
  }
  const format = captionFormat(originalBody);
  if (!format) {
    finish(null, "已命中字幕请求，但响应为空或格式不支持");
    return;
  }

  const mapCaptions = captionMappers[format];
  function fallback(reason) {
    if (finished || !waitingForNative) {
      return;
    }
    waitingForNative = false;
    if (nativeDeadline !== undefined) {
      clearTimeout(nativeDeadline);
    }
    // 手动选择了中文时，手头的响应已经是中文，避免再次翻译译文。
    if (request.isTranslation) {
      finish(null, reason);
      return;
    }

    const plainText = format === "json3" ? (text) => text : decodeCaptionText;
    let batches;
    try {
      batches = getTextBatches(originalBody, mapCaptions, plainText);
    } catch {
      finish(null, "原文字幕解析失败，无法备用翻译");
      return;
    }
    if (!batches.length) {
      finish(null, "原文没有可翻译的字幕行");
      return;
    }

    let remaining = batches.length;
    let lastError;
    const translations = new Map();
    finishTextTranslation = () => {
      const merged = mapCaptions(originalBody, (_time, text) => {
        const translation = translations.get(plainText(text));
        return translation && (format === "json3" ? translation : escapeCaptionText(translation));
      });
      const result = merged ? "已用 Google 备用翻译合成双语字幕" : `备用翻译${lastError || "无可用结果"}`;
      finish(merged, `${reason}，${result}`);
    };

    for (const batch of batches) {
      const collect = (values, error) => {
        if (finished) {
          return;
        }
        if (values) {
          values.forEach((value, index) => {
            if (typeof value === "string") {
              const text = normalizeCaptionText(value);
              if (text && text !== batch[index]) {
                translations.set(batch[index], text);
              }
            }
          });
        } else {
          lastError = error;
        }
        remaining -= 1;
        if (!remaining) {
          finishTextTranslation();
        }
      };
      try {
        requestTextTranslation(batch, request.sourceLanguage, collect);
      } catch {
        collect(null, "无法发起请求");
      }
    }
  }

  if (typeof setTimeout === "function") {
    deadline = setTimeout(() => {
      if (finishTextTranslation) {
        finishTextTranslation();
      } else {
        finish(null, "配对字幕请求超时");
      }
    }, CAPTION_TIMEOUT_MS);
    nativeDeadline = setTimeout(() => fallback("YouTube 配对字幕请求超时"), NATIVE_TIMEOUT_MS);
  }
  try {
    $httpClient.get({ url: request.otherUrl, headers, timeout: 2 }, (error, response, otherBody) => {
      if (finished || !waitingForNative) {
        return;
      }
      const status = response ? statusCode(response) : null;
      if (error || !response || (status !== null && (status < 200 || status >= 300))) {
        fallback(status === null ? "YouTube 配对字幕请求失败" : `YouTube 配对字幕请求 HTTP ${status}`);
        return;
      }
      if (captionFormat(otherBody) !== format) {
        fallback("YouTube 配对字幕格式不一致");
        return;
      }

      const source = request.isTranslation ? otherBody : originalBody;
      const target = request.isTranslation ? originalBody : otherBody;
      try {
        const merged = mergeNativeCaptions(source, target, mapCaptions);
        if (merged) {
          finish(merged, "已合成双语字幕");
          return;
        }
        fallback("YouTube 字幕没有匹配的双语行");
      } catch {
        fallback("YouTube 配对字幕解析失败");
      }
    });
  } catch {
    fallback("无法发起 YouTube 配对字幕请求");
  }
}

handleResponse();
