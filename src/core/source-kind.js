// Host-category hints, not authentication or assessments of factual accuracy.
const suffix=(host,base)=>host===base||host.endsWith('.'+base);
const GOVERNMENT=['gouv.fr','go.jp','gc.ca','gob.mx','gob.es','gob.cl','govt.nz','gov.il'];
const INSTITUTIONS=['worldbank.org','un.org','europa.eu','who.int','oecd.org','wto.org','imf.org'];
export function sourceKind(raw){
 const host=String(raw||'').toLowerCase().replace(/\.$/,'');
 if(/(?:^|\.)gov(?:\.[a-z]{2})?$/.test(host)||/\.mil$/.test(host)||GOVERNMENT.some(d=>suffix(host,d)))return 'government_domain';
 if(INSTITUTIONS.some(d=>suffix(host,d)))return 'intergovernmental_domain';
 if(/\.edu$/.test(host)||/\.(?:edu|ac)\.[a-z]{2}$/.test(host))return 'academic_domain';
 if(suffix(host,'crossref.org'))return 'scholarly_metadata_domain';
 if(suffix(host,'github.com'))return 'repository_platform';
 return 'other_domain';
}
export const institutionalDomain=host=>['government_domain','intergovernmental_domain','academic_domain','scholarly_metadata_domain'].includes(sourceKind(host));
export const sourcePriority=host=>({'government_domain':2,'intergovernmental_domain':2,'academic_domain':1,'scholarly_metadata_domain':1}[sourceKind(host)]||0);
