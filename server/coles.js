// Parses a Coles search page into normalized product objects.
const IMAGE_BASE = 'https://cdn.productimages.coles.com.au/productimages';

/**
 * @param {string} html
 * @returns {Array<{store:string,id:string,name:string,brand:string|null,size:string|null,
 *   priceCents:number,wasPriceCents:number|null,unitPrice:string|null,imageUrl:string|null,
 *   inStock:boolean}>|null} null when the page has no usable payload (e.g. a block page)
 */
export function parseColesSearch(html) {
  const match = html.match(/<script[^>]*id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (!match) return null;

  let data;
  try {
    data = JSON.parse(match[1]);
  } catch {
    return null;
  }

  const results = data?.props?.pageProps?.searchResults?.results;
  if (!Array.isArray(results)) return [];

  return results
    .filter((item) => item && item._type === 'PRODUCT' && item.pricing)
    .map((item) => ({
      store: 'COLES',
      id: String(item.id),
      name: item.name || 'Unknown product',
      brand: item.brand || null,
      size: item.size || null,
      priceCents: Math.round(Number(item.pricing.now) * 100),
      wasPriceCents: item.pricing.was ? Math.round(Number(item.pricing.was) * 100) : null,
      unitPrice: item.pricing.comparable || null,
      imageUrl: item.imageUris?.[0]?.uri ? IMAGE_BASE + item.imageUris[0].uri : null,
      inStock: item.availability !== false,
    }))
    .filter((product) => Number.isFinite(product.priceCents) && product.priceCents > 0);
}
