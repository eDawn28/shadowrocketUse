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
  const results = [];
  const messages = [];
  let respond;
  let expire;

  runInNewContext(script, {
    $request: { url, headers },
    $response: { status: 200, body },
    $httpClient: { get(options, callback) { requests.push(options); respond = callback; } },
    $done(result) { results.push(result.body); },
    console: { log(message) { messages.push(message); } },
    setTimeout(callback) { expire = callback; return 1; },
    clearTimeout() {},
  });

  return {
    requests,
    results,
    messages,
    respond: () => respond(null, { status }, alternate),
    expire: () => expire(),
  };
}

test("保留 XML 字幕标签、时间和转义，拼入同一时间的中文", () => {
  const result = run({ headers: { "user-agent": "YouTube", Cookie: "test-cookie" } });
  assert.equal(result.requests[0].url, `${endpoint}&tlang=zh-Hans`);
  assert.equal(result.requests[0].headers["User-Agent"], "YouTube");
  assert.equal(result.requests[0].headers.Cookie, undefined);
  result.respond();
  assert.deepEqual(result.results, [originalXml.replace("</p>", "\n汤姆 &amp; 山姆</p>")]);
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

test("服务失败、返回非字幕或时间不一致时保留原响应", () => {
  for (const result of [
    run({ status: 529 }),
    run({ alternate: "<html>Unavailable</html>" }),
    run({ alternate: translatedXml.replace('t="1000"', 't="1250"') }),
    run({ body: '{"events":[]}', alternate: "{broken" }),
  ]) {
    result.respond();
    assert.deepEqual(result.results, [undefined]);
  }
});

test("请求超时后放行原字幕，迟到的回调不会再次回复播放器", () => {
  const result = run();
  result.expire();
  result.respond();
  assert.deepEqual(result.results, [undefined]);
});
