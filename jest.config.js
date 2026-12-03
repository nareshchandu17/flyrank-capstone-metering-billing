module.exports = {
  testEnvironment: 'node',

  roots: ['<rootDir>/tests'],

  testMatch: ['**/*.test.js'],

  setupFilesAfterEnv: ['<rootDir>/tests/setup.js'],

  testTimeout: 30000,

  clearMocks: true,
  restoreMocks: true,

  coverageDirectory: 'coverage',

  coverageReporters: ['text', 'lcov'],

  collectCoverageFrom: [
    'src/**/*.js',
    '!src/server.js',
    '!src/config/database.js'
  ],

  transformIgnorePatterns: [
    'node_modules/(?!(uuid)/)'
  ],

  moduleNameMapper: {
    '^uuid$': 'uuid'
  }
};
