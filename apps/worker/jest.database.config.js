module.exports = {
  ...require('./jest.config'),
  roots: ['<rootDir>/test/database'],
  testMatch: ['**/*.db.ts'],
};
