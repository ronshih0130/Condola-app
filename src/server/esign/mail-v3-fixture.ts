// Synthetic copy only. Imported by tests, never by a production module.
import type { EsignMailCatalog } from '../../i18n/lanes/brand-v3-esign-mail';
export const testMailCatalog: EsignMailCatalog = {
  code: { approved: true, approval: 'TEST-ONLY Round24-Q1', version: 'test-1', subject: 'TEST code', body: 'TEST {code} {minutes}' },
  signing: { approved: true, approval: 'TEST-ONLY Round24-Q2-Q3-Q5', version: 'test-1', subject: 'TEST signing',
    body: 'TEST {company} {property} {deadline}', legalNotice: 'TEST legal', cta: 'TEST open' },
};
