import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG, setRuntimeConfig } from '../src/config.js';
import { parseBingResults, webSearch } from '../src/web-search.js';

const destination = 'https://docs.docker.com/get-started/';
const tracking = `https://www.bing.com/ck/a?!&amp;u=a1${Buffer.from(destination).toString('base64url')}&amp;ntb=1`;
const resultHtml = `<li class="b_algo"><h2><a href="${tracking}">Docker documentation</a></h2><p>Official documentation</p></li>`;

function mockSearch(t, responder, searchUrl = 'https://cn.bing.com/search') {
  const original = globalThis.fetch;
  const config = structuredClone(DEFAULT_CONFIG);
  config.webSearch.searchUrl = searchUrl;
  setRuntimeConfig(config);
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(new URL(url));
    return responder(new URL(url));
  };
  t.after(() => { globalThis.fetch = original; setRuntimeConfig(null); });
  return calls;
}

test('a Bing China homepage redirect retries the global search endpoint with the original query', async (t) => {
  const query = 'Docker 官方文档';
  const calls = mockSearch(t, (url) => ({ ok: true, status: 200,
    url: url.hostname === 'cn.bing.com' ? 'https://www.bing.com/' : url.href,
    text: async () => url.hostname === 'cn.bing.com' ? '<html><title>Bing</title></html>' : resultHtml,
  }));
  const result = await webSearch(query);
  assert.equal(result.results[0].url, destination);
  assert.deepEqual(calls.map((url) => url.hostname), ['cn.bing.com', 'www.bing.com']);
  assert(calls.every((url) => url.pathname === '/search' && url.searchParams.get('q') === query));
});

test('search results use the heading link and decode the real article URL', () => {
  const html = `<li class="b_algo"><a href="https://unrelated.example/">Publisher logo</a><h2><a href="${tracking}">Docker &amp; containers</a></h2><p>Official docs</p></li>`;
  assert.deepEqual(parseBingResults(html), [{ title: 'Docker & containers', url: destination, snippet: 'Official docs' }]);
});

test('Bing result classes and attributes can vary without losing results', () => {
  const html = `<li data-id="1" class='b_algo extra'><h2><a HREF='https://example.com/a?x=1&amp;y=2'>A &#183; B</a></h2><p>Snippet</p></li>`;
  assert.deepEqual(parseBingResults(html), [{ title: 'A · B', url: 'https://example.com/a?x=1&y=2', snippet: 'Snippet' }]);
});

test('custom Bing-compatible endpoints do not send failed queries to another provider', async (t) => {
  const calls = mockSearch(t, () => ({ ok: true, status: 200,
    url: 'https://search.example/', text: async () => '<html>No results</html>',
  }), 'https://search.example/search');
  await assert.rejects(webSearch('test query'), /没有解析到结果/);
  assert.equal(calls.length, 1);
});

test('successful global search does not make an extra request', async (t) => {
  const calls = mockSearch(t, (url) => ({ ok: true, status: 200,
    url: url.href, text: async () => resultHtml,
  }), 'https://www.bing.com/search');
  const result = await webSearch('Docker docs');
  assert.equal(result.results.length, 1);
  assert.equal(calls.length, 1);
});

test('tracking parameters cannot turn a result into a non-web URL', () => {
  const url = 'https://www.bing.com/ck/a?u=a1' + Buffer.from('javascript:alert(1)').toString('base64url');
  const results = parseBingResults(`<li class="b_algo"><h2><a href="${url}">Invalid destination</a></h2></li>`);
  assert(!results.some((result) => result.url.startsWith('javascript:')));
});

function mockDeepSeek(t, response, settings = {}) {
  const config = structuredClone(DEFAULT_CONFIG);
  config.webSearch.provider = 'deepseek';
  config.webSearch.maxResults = 2;
  Object.assign(config.webSearch.deepseek, { apiKey: 'test-key' }, settings);
  setRuntimeConfig(config);
  t.after(() => setRuntimeConfig(null));
  return t.mock.method(globalThis, 'fetch', async () => Response.json(response));
}

test('DeepSeek Flash uses the server tool and returns bounded, deduplicated links', async (t) => {
  const url = 'https://example.com/news';
  const citationUrl = 'https://example.com/docs';
  const fetchMock = mockDeepSeek(t, {
    status: 'completed',
    output: [
      { type: 'web_search_call', status: 'completed', action: { type: 'search', sources: [
        { url: 'javascript:alert(1)', title: 'Invalid URL' },
        { url, title: 'News', snippet: 'News summary' },
        { url, title: 'Duplicate' }
      ] } },
      { type: 'message', content: [{ type: 'output_text', text: 'Summary', annotations: [
        { type: 'url_citation', url, title: 'Duplicate citation' },
        { type: 'url_citation', url: citationUrl, title: 'Docs' },
        { type: 'url_citation', url: 'https://example.com/extra', title: 'Over the result limit' }
      ] }] }
    ]
  }, { model: 'deepseek-v4-flash' });

  const query = '今天的新闻';
  assert.deepEqual(await webSearch(query), { query, results: [
    { url, title: 'News', snippet: 'News summary' },
    { url: citationUrl, title: 'Docs', snippet: '' }
  ] });
  assert.equal(fetchMock.mock.callCount(), 1);
  const [endpoint, request] = fetchMock.mock.calls[0].arguments;
  assert.equal(String(endpoint), 'https://api.deepseek.com/responses');
  assert.equal(request.method, 'POST');
  assert.equal(request.headers.authorization, 'Bearer test-key');
  const body = JSON.parse(request.body);
  assert.equal(body.model, 'deepseek-v4-flash');
  assert.deepEqual(body.tools, [{ type: 'deepseek_web_search' }]);
  assert.deepEqual(body.reasoning, { effort: 'none' });
  assert(body.input.includes(query));
});

test('DeepSeek Flash does not mistake an unsourced model answer for a search', async (t) => {
  mockDeepSeek(t, { output_text: 'A model answer with no search call' });
  await assert.rejects(webSearch('查询'), /未执行联网搜索/);
});

test('DeepSeek Flash returns an empty list when the completed search has no sources', async (t) => {
  mockDeepSeek(t, {
    output: [{ type: 'web_search_call', status: 'completed', action: { type: 'search', sources: [] } }]
  });
  assert.deepEqual(await webSearch('查询'), { query: '查询', results: [] });
});

test('custom DeepSeek gateways retain the original Responses tool and summary', async (t) => {
  const fetchMock = mockDeepSeek(t, { output_text: 'Gateway summary' }, { baseUrl: 'https://gateway.example/responses' });
  assert.deepEqual((await webSearch('查询')).results, [
    { title: 'DeepSeek 搜索', url: '', snippet: 'Gateway summary' }
  ]);
  const [, request] = fetchMock.mock.calls[0].arguments;
  assert.deepEqual(JSON.parse(request.body).tools, [{ type: 'web_search' }]);
});
