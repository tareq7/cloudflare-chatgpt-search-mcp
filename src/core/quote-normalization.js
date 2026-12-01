// Shared typographic quotation comparison contract.
export const quoteFold=s=>s.normalize('NFKC').toLowerCase().replace(/[\u2018\u2019\u201a\u201b\u2032\u00b4`]/g,"'").replace(/[\u201c-\u201f\u2033\u00ab\u00bb]/g,'"').replace(/[\u2010-\u2015\u2212\ufe58\ufe63\uff0d]/g,'-');
export const quoteNorm=s=>quoteFold(String(s??"")).replace(/\s+/gu,' ').trim();
