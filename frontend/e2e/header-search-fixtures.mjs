import { mockFavorites } from './favorites-fixtures.mjs';
import { searchLocal, searchOnline, savedOnline, duplicateSearchResults } from '../tests/fixtures/header-search.mjs';
import { tickerChart } from '../tests/fixtures/ticker.mjs';
import { portfolio } from './fixtures.mjs';
import { portfolioSummary } from '../tests/fixtures/portfolio-summary.mjs';

export async function mockHeaderSearch(page, { noPortfolios = false, longResults = false, onlineFirst = false } = {}) {
  const fixture = await mockFavorites(page, { ids: [] });
  const calls = [];
  let created = false;
  let members = [1, 2];
  const delayedLocal = Promise.withResolvers();
  if (!onlineFirst) delayedLocal.resolve();
  if (onlineFirst) await page.route('**/api/config/search', route => route.fulfill({ json: { minQueryLength: 3, onlineDelayMs: 0 } }));
  await page.route(/\/api\/instruments(?:\/|\?|$)/, async route => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const method = request.method();
    calls.push({ path, method, query: Object.fromEntries(url.searchParams), ...(request.postData() ? { body: request.postDataJSON() } : {}) });
    if (path === '/api/instruments/search') {
      await delayedLocal.promise;
      const local = longResults ? Array.from({ length: 10 }, (_, i) => ({ ...searchLocal, id: 100 + i, name: `Stock search result ${i + 1}`, ticker: `LONG${i}`, figi: `BBG000QA${i}`, isin: `DE000000${String(i).padStart(4, '0')}` })) : [searchLocal];
      return route.fulfill({ json: local.map(row => ({ ...row, favorite: fixture.api.ids.includes(row.id), inPortfolio: url.searchParams.has('portfolioId') && members.includes(row.id) })) });
    }
    if (path === '/api/instruments/search/online') return route.fulfill({ json: { provider: 'YAHOO', results: (longResults
      ? Array.from({ length: 10 }, (_, i) => ({ ...searchOnline, name: `Online stock ${i + 1}`, ticker: `ONLINE${i}`, yahooSymbol: `ONLINE${i}`, figi: `BBGQAONLINE${i}`, isin: `US000000${String(i).padStart(4, '0')}` }))
      : duplicateSearchResults).map(row => ({ ...row,
      ...(row.yahooSymbol?.startsWith('EMPTY') && created ? { existingInstrumentId: savedOnline.id } : {}),
      favorite: fixture.api.ids.includes(row.existingInstrumentId ?? (row.yahooSymbol?.startsWith('EMPTY') ? savedOnline.id : 0)),
      inPortfolio: url.searchParams.has('portfolioId') && members.includes(row.existingInstrumentId),
    })) } });
    if (path === '/api/instruments' && method === 'POST') { created = true; return route.fulfill({ json: savedOnline }); }
    const chart = /^\/api\/instruments\/(3|4)\/chart$/.exec(path);
    if (chart) {
      const item = Number(chart[1]) === 3 ? savedOnline : searchLocal;
      return route.fulfill({ json: tickerChart({ instrument: { id: item.id, name: item.name, ticker: item.ticker, isin: item.isin }, favorite: fixture.api.ids.includes(item.id), buys: [] }) });
    }
    return route.fallback();
  });
  await page.route('**/api/portfolios/1', route => route.fulfill({ json: { ...portfolio, itemCount: members.length, instrumentIds: members } }));
  await page.route(/\/api\/portfolios\/1\/items(?:\/\d+)?$/, route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === 'POST') {
      const added = request.postDataJSON().instrumentIds.filter(id => !members.includes(id));
      members = [...new Set([...members, ...added])];
      return route.fulfill({ json: { added, skipped: [] } });
    }
    if (request.method() === 'DELETE') {
      members = members.filter(id => id !== Number(path.split('/').at(-1)));
      return route.fulfill({ status: 204 });
    }
    return route.fallback();
  });
  if (noPortfolios) {
    await page.route('**/api/portfolios', route => route.fulfill({ json: { portfolios: [], limit: 10 } }));
    await page.route('**/api/portfolios/summaries', route => {
      const summary = portfolioSummary();
      return route.fulfill({ json: { ...summary, summaries: [], total: { ...summary.total, portfolioCount: 0, positionCount: 0 }, refresh: { ...summary.refresh, autoFetch: false, estimate: { requests: fixture.api.ids.length } } } });
    });
  }
  return { ...fixture, calls, get members() { return [...members]; }, releaseLocal() { delayedLocal.resolve(); }, dispose() { delayedLocal.resolve(); fixture.dispose(); } };
}
