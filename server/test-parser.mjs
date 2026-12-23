import { readFileSync } from 'node:fs';
import { parseColesSearch } from './coles.js';

const html = readFileSync(
  new URL('../app/src/test/resources/fixtures/coles_search.html', import.meta.url),
  'utf8',
);
const products = parseColesSearch(html);

if (!products || products.length !== 1) {
  console.error('FAIL: expected exactly one parsed product, got', products);
  process.exit(1);
}
const [milk] = products;
if (milk.name !== 'Full Cream Milk' || milk.priceCents !== 310 || milk.size !== '2L') {
  console.error('FAIL: unexpected product', milk);
  process.exit(1);
}
console.log('OK', JSON.stringify(milk));
