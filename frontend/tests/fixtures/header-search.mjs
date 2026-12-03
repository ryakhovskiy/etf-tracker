import { favoriteInstruments } from './favorites.mjs';

export const searchConfig = { minQueryLength: 3, onlineDelayMs: 1000 };
export const searchLocal = {
  id: 4, name: favoriteInstruments[3].name, ticker: 'FLAT', type: 'STOCK',
  isin: 'DE0007164600', wkn: '716460', figi: 'BBG000QA0004',
  exchCode: 'GR', currency: 'EUR', inPortfolio: false, favorite: false,
};
export const searchOnline = {
  source: 'YAHOO', name: favoriteInstruments[2].name, ticker: 'EMPTY',
  yahooSymbol: 'EMPTY', type: 'STOCK', isin: 'US0378331005',
  figi: 'BBG000QA0003', exchangeName: 'NASDAQ', currency: 'USD',
  inPortfolio: false, favorite: false,
};
export const savedOnline = { ...searchOnline, id: 3, wkn: null };
export const searchPortfolio = { id: 1, name: 'Search regression', instrumentIds: [1, 2], itemLimit: 30, itemCount: 2, createdAt: '2026-01-01' };

// Cover the two public identity paths: stored ID, then provider identities.
export const duplicateSearchResults = [
  { ...searchLocal, source: 'YAHOO', existingInstrumentId: searchLocal.id },
  searchOnline,
  { ...searchOnline, yahooSymbol: 'EMPTY.A', ticker: 'EMPTY.A', isin: undefined },
  { ...searchOnline, yahooSymbol: 'EMPTY.B', ticker: 'EMPTY.B', figi: undefined },
];
