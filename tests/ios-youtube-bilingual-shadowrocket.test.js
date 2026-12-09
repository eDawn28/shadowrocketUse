const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const { runInNewContext } = require("node:vm");

const script = readFileSync(join(__dirname, "..", "ios-youtube-bilingual-shadowrocket.js"), "utf8");
const endpoint = "https://www.youtube.com/api/timedtext?lang=en&v=demo&signature=a%2Bb";
const originalXml = '<timedtext><body><p t="1000" d="1200"><s>Tom &amp; Sam</s></p></body></timedtext>';
const translatedXml = '<timedtext><body><p d="1200" t="1000"><s>汤姆 &amp; 山姆</s></p></body></timedtext>';

function run({ url = endpoint, body = originalXml, alternate = translatedXml, status = 200, headers = {} } = {}) {
  const requests = [];
  const translateCalls = [];
  const results = [];
  const messages = [];
  const timers = new Map();
  let respond;

  runInNewContext(script, {
    $request: { url, headers },
    $response: { status: 200, body },
    $httpClient: {
      get(options, callback) { requests.push(options); respond = callback; },
      post(options, callback) { translateCalls.push({ options, callback }); },
    },
    $done(result) { results.push(result.body); },
    console: { log(message) { messages.push(message); } },
    setTimeout(callback, milliseconds) { timers.set(milliseconds, callback); return milliseconds; },
    clearTimeout(handle) { timers.delete(handle); },
  });

  return {
    requests,
    translateCalls,
    results,
    messages,
    respond: () => respond(null, { status }, alternate),
    expire: (milliseconds) => timers.get(milliseconds)(),
    translate: (values, status = 200, index = 0) => {
      translateCalls[index].callback(null, { status }, JSON.stringify(values));
    },
  };
}

test("保留 XML 字幕标签、时间和转义，拼入同一时间的中文", () => {
  const result = run({ headers: { "user-agent": "YouTube", Cookie: "test-cookie" } });
  assert.equal(result.requests[0].url, `${endpoint}&tlang=zh-Hans`);
  assert.equal(result.requests[0].headers["User-Agent"], "YouTube");
  assert.equal(result.requests[0].headers.Cookie, undefined);
  result.respond();
  assert.deepEqual(result.results, [originalXml.replace("</p>", "\n汤姆 &amp; 山姆</p>")]);
  assert.equal(result.translateCalls.length, 0);
});

test("播放器已选简体中文时补回原文，保持原文在第一行", () => {
  const result = run({ url: `${endpoint}&tlang=zh-CN`, body: translatedXml, alternate: originalXml });
  assert.equal(result.requests[0].url, endpoint);
  result.respond();
  assert.deepEqual(result.results, [originalXml.replace("</p>", "\n汤姆 &amp; 山姆</p>")]);
});

test("旧版 XML 的小数秒字幕可按相同时间配对", () => {
  const body = '<transcript><text start="1.2" dur="0.8">Hello</text></transcript>';
  const alternate = '<transcript><text start="1.200" dur="0.8">你好</text></transcript>';
  const result = run({ body, alternate });
  result.respond();
  assert.deepEqual(result.results, [body.replace("</text>", "\n你好</text>")]);
});

test("JSON3 只配对时间一致的对白，并保留原来的词级时间", () => {
  const body = { events: [
    { tStartMs: 500, dDurationMs: 600, segs: [{ utf8: "Hello", tOffsetMs: 0 }] },
    { tStartMs: 900, segs: [{ utf8: "Next" }] },
    { tStartMs: 950, wWinId: 1 },
  ] };
  const alternate = { events: [
    { tStartMs: 500, segs: [{ utf8: "你好" }] },
    { tStartMs: 910, segs: [{ utf8: "下一句" }] },
  ] };
  const result = run({ body: JSON.stringify(body), alternate: JSON.stringify(alternate) });
  result.respond();
  body.events[0].segs.push({ utf8: "\n你好" });
  assert.deepEqual(JSON.parse(result.results[0]), body);
});

test("WebVTT 保留字幕编号、时间、排版参数和备注", () => {
  const body = [
    "WEBVTT", "", "NOTE 来源", "", "1", "00:00:01.200 --> 00:00:02.200 align:start", "<c>Hi</c>",
    "", "00:03.000 --> 00:04.000", "Bye", "",
  ].join("\r\n");
  const alternate = ["WEBVTT", "", "00:01.200 --> 00:02.200", "你好", ""].join("\n");
  const result = run({ body, alternate });
  result.respond();
  assert.deepEqual(result.results, [body.replace("<c>Hi</c>", "<c>Hi</c>\r\n你好")]);
  assert.match(result.messages[0], /已合成双语字幕/);
});

test("JSON3 合并同段对白的换行并保留说话人分行和逐词时间", () => {
  const events = [
    { tStartMs: 100, dDurationMs: 1200, segs: [
      { utf8: "And then", tOffsetMs: 0 },
      { utf8: "\r\n" },
      { utf8: "another idea appears.", tOffsetMs: 300 },
    ] },
    { tStartMs: 1500, segs: [{ utf8: "- Ready?\n- Ready." }] },
    { tStartMs: 2500, wWinId: 1, aAppend: 1, segs: [{ utf8: "\n" }] },
  ];
  const translated = { events: [
    { tStartMs: 100, segs: [{ utf8: "然后\n又有了个新点子。" }] },
    { tStartMs: 1500, segs: [{ utf8: "准备好了吗？准备好了。" }] },
  ] };
  const result = run({ body: JSON.stringify({ events }), alternate: JSON.stringify(translated) });
  result.respond();
  const merged = JSON.parse(result.results[0]).events;
  events[0].segs[1].utf8 = " ";
  events[0].segs.push({ utf8: "\n然后又有了个新点子。" });
  events[1].segs.push({ utf8: "\n准备好了吗？准备好了。" });
  assert.deepEqual(merged, events);
  assert.equal(result.translateCalls.length, 0);
});

test("备用翻译也会合并 XML 固定换行，并保留分词标签和排版信息", () => {
  const body = '<timedtext><body><p t="1000" d="1200" wp="2"><s t="0">Try one</s><br/><s t="300">thing &amp; see.</s></p></body></timedtext>';
  const result = run({ body, status: 529 });
  result.respond();
  assert.equal(new URLSearchParams(result.translateCalls[0].options.body).get("q"), "Try one thing & see.");
  result.translate(["先试一件事，\n看看结果。"]);
  assert.deepEqual(result.results, [body.replace("<br/>", " ").replace("</p>", "\n先试一件事，看看结果。</p>")]);
});

test("WebVTT 合并普通硬换行并保留说话人标记、未匹配字幕和 CRLF", () => {
  const body = [
    "WEBVTT", "", "00:01.000 --> 00:02.000 align:start", "<c>Next line</c>", "wraps here.", "",
    "00:02.000 --> 00:03.000", "<v Alex>Hi</v>", "<v Sam>Hey</v>", "",
    "00:03.000 --> 00:04.000", "Only", "original", "",
  ].join("\r\n");
  const alternate = [
    "WEBVTT", "", "00:01.000 --> 00:02.000", "下一行。", "", "00:02.000 --> 00:03.000", "你好。", "",
  ].join("\n");
  const result = run({ body, alternate });
  result.respond();
  assert.deepEqual(result.results, [body
    .replace("</c>\r\nwraps here.", "</c> wraps here.\r\n下一行。")
    .replace("<v Sam>Hey</v>", "<v Sam>Hey</v>\r\n你好。")]);
});

test("有字幕请求但响应格式不支持时，记录可诊断的结果", () => {
  const result = run({ body: "<html>Bad request</html>" });
  assert.equal(result.requests.length, 0);
  assert.deepEqual(result.results, [undefined]);
  assert.match(result.messages[0], /已命中字幕请求，但响应为空或格式不支持/);
});

test("收到内部配对请求、已有中文原文或用户选择其他语言时原样放行", () => {
  for (const result of [
    run({ headers: { "x-clashcloud-caption-fetch": "1" } }),
    run({ url: endpoint.replace("lang=en", "lang=zh-Hans") }),
    run({ url: `${endpoint}&tlang=ja` }),
  ]) {
    assert.equal(result.requests.length, 0);
    assert.deepEqual(result.results, [undefined]);
  }
});

test("备用翻译也失败时保留原响应", () => {
  for (const result of [
    run({ status: 529 }),
    run({ alternate: "<html>Unavailable</html>" }),
    run({ alternate: translatedXml.replace('t="1000"', 't="1250"') }),
    run({ body: '{"events":[]}', alternate: "{broken" }),
  ]) {
    result.respond();
    if (result.translateCalls.length) {
      result.translate(null, 429);
    }
    assert.deepEqual(result.results, [undefined]);
  }
});

test("YouTube 中文字幕返回 529 时，用原文文本做备用翻译并转义译文", () => {
  const result = run({ status: 529, headers: { Cookie: "test-cookie" } });
  result.respond();
  const { url, headers, body } = result.translateCalls[0].options;
  assert.match(url, /^https:\/\/translate\.googleapis\.com\/translate_a\/t\?client=gtx&tl=zh-CN&sl=en$/);
  assert.equal(headers.Cookie, undefined);
  assert.deepEqual([...new URLSearchParams(body)], [["q", "Tom & Sam"]]);
  result.translate(["汤姆 & 山姆 <角色>"]);
  assert.deepEqual(result.results, [originalXml.replace("</p>", "\n汤姆 &amp; 山姆 &lt;角色&gt;</p>")]);
  assert.match(result.messages[0], /HTTP 529.*已用 Google 备用翻译/);
});

test("手动选择中文时已有译文，获取原文失败后保留该译文", () => {
  const result = run({ url: `${endpoint}&tlang=zh-Hans`, body: translatedXml, status: 403 });
  result.respond();
  assert.equal(result.translateCalls.length, 0);
  assert.deepEqual(result.results, [undefined]);
});

test("原声字幕重复时去重，并限制长字幕最多发送三个批次", () => {
  const events = Array.from({ length: 300 }, (_, index) => ({
    tStartMs: index * 1000,
    segs: [{ utf8: index === 1 ? "Line 0" : `Line ${index}` }],
  }));
  const result = run({ body: JSON.stringify({ events }), status: 429 });
  result.respond();
  assert.equal(result.translateCalls.length, 3);
  const first = new URLSearchParams(result.translateCalls[0].options.body).getAll("q");
  assert.equal(first.filter((text) => text === "Line 0").length, 1);
  result.translate(first.map((text) => `译文 ${text}`));
  result.expire(4500);
  const merged = JSON.parse(result.results[0]).events;
  assert.equal(merged[0].segs[1].utf8, "\n译文 Line 0");
  assert.equal(merged[1].segs[1].utf8, "\n译文 Line 0");
  assert.deepEqual(merged[299], events[299]);
});

test("备用翻译返回数量不一致时保留原文，避免译文串行", () => {
  const result = run({ status: 529 });
  result.respond();
  result.translate(["你好", "多出来的一句"]);
  assert.deepEqual(result.results, [undefined]);
});

test("请求到期时放行原字幕，迟到的原生和备用回调只会被忽略", () => {
  const result = run();
  result.expire(1500);
  assert.equal(result.translateCalls.length, 1);
  result.respond();
  result.expire(4500);
  result.translate(["迟到的译文"]);
  assert.deepEqual(result.results, [undefined]);
});
