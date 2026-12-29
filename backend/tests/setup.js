'use strict';

// Set required environment variables before any module is loaded by tests.
// Suites seed rows with fixed dates, which would otherwise count as a day old
// and be refreshed mid-test. The refresh has its own suite.
process.env.CATALOG_SYNC_HOURS = '0';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-do-not-use-in-prod';
