const TARGET_LANGUAGE = "zh-Hans";
const FETCH_HEADER = "X-ClashCloud-Caption-Fetch";
const CAPTION_URL = /^https:\/\/www\.youtube\.com\/api\/timedtext\?([^#]+)$/;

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
  return { otherUrl, isTranslation: Boolean(translation) };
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

function mergeJsonCaptions(original, translated) {
  const source = JSON.parse(original);
  const target = JSON.parse(translated);
  if (!Array.isArray(source.events) || !Array.isArray(target.events)) {
    return null;
  }

  const translations = new Map();
  for (const event of target.events) {
    if (Array.isArray(event?.segs)) {
      addCue(translations, event.tStartMs, captionText(event.segs));
    }
  }

  let changed = false;
  for (const event of source.events) {
    if (!Array.isArray(event?.segs)) {
      continue;
    }
    const text = captionText(event.segs);
    if (!text.trim()) {
      continue;
    }
    const translation = translations.get(event.tStartMs)?.shift();
    if (translation && translation !== text.trim()) {
      event.segs.push({ utf8: `${text.endsWith("\n") ? "" : "\n"}${translation}` });
      changed = true;
    }
  }
  return changed ? JSON.stringify(source) : null;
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

function stripCaptionMarkup(body) {
  // 保留转义实体，避免把译文中的尖括号、& 等符号写成标记。
  return body.replace(/<br\s*\/?>/gi, " ").replace(/<[^>]*>/g, "").replace(/\s+/g, " ").trim();
}

function mergeXmlCaptions(original, translated) {
  const cuePattern = /(<(p|text)\b([^>]*)>)([\s\S]*?)(<\/\2\s*>)/g;
  const translations = new Map();
  for (const [, , tag, attributes, body] of translated.matchAll(cuePattern)) {
    addCue(translations, xmlCueTime(tag, attributes), stripCaptionMarkup(body));
  }

  const merged = original.replace(cuePattern, (cue, open, tag, attributes, body, close) => {
    const text = stripCaptionMarkup(body);
    if (!text) {
      return cue;
    }
    const translation = translations.get(xmlCueTime(tag, attributes))?.shift();
    return translation && translation !== text ? `${open}${body}\n${translation}${close}` : cue;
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
  return { time: Math.round(seconds * 1000), newline: cue[2], text: stripCaptionMarkup(cue[3]) };
}

function mergeVttCaptions(original, translated) {
  const separator = /((?:\r?\n[ \t]*){2,})/;
  const translations = new Map();
  for (const block of translated.split(separator)) {
    const cue = getVttCue(block);
    if (cue) {
      addCue(translations, cue.time, cue.text);
    }
  }

  const merged = original.split(separator).map((block) => {
    const cue = getVttCue(block);
    if (!cue?.text) {
      return block;
    }
    const translation = translations.get(cue.time)?.shift();
    if (!translation || translation === cue.text) {
      return block;
    }
    const trailing = block.endsWith(cue.newline) ? cue.newline : "";
    const content = trailing ? block.slice(0, -trailing.length) : block;
    return `${content}${cue.newline}${translation}${trailing}`;
  }).join("");
  return merged === original ? null : merged;
}

const mergers = { json3: mergeJsonCaptions, xml: mergeXmlCaptions, vtt: mergeVttCaptions };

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
  function finish(body, reason) {
    if (finished) {
      return;
    }
    finished = true;
    if (deadline !== undefined) {
      clearTimeout(deadline);
    }
    console.log(`ClashCloud YouTube 字幕：${reason ? `${reason}，保留播放器原字幕` : "已合成双语字幕"}`);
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

  if (typeof setTimeout === "function") {
    deadline = setTimeout(() => finish(null, "配对字幕请求超时"), 4500);
  }
  try {
    $httpClient.get({ url: request.otherUrl, headers, timeout: 4 }, (error, response, otherBody) => {
      if (finished) {
        return;
      }
      const status = response ? statusCode(response) : null;
      if (error || !response || (status !== null && (status < 200 || status >= 300))) {
        finish(null, status === null ? "配对字幕请求失败" : `配对字幕请求失败，HTTP ${status}`);
        return;
      }
      if (captionFormat(otherBody) !== format) {
        finish(null, "配对字幕格式不一致");
        return;
      }

      const source = request.isTranslation ? otherBody : originalBody;
      const target = request.isTranslation ? originalBody : otherBody;
      try {
        // 只按相同的起始时间配对，跳过无法确认对应关系的字幕。
        const merged = mergers[format](source, target);
        finish(merged, merged ? null : "没有可合成的字幕行");
      } catch {
        finish(null, "字幕内容解析失败");
      }
    });
  } catch {
    finish(null, "无法发起配对字幕请求");
  }
}

handleResponse();
