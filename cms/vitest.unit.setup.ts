// No `.env` and no test-database guard: unit specs never reach Postgres, so
// they must not depend on (or be refused because of) `DATABASE_URL`.

// A few modules read the mode when they run. The suite never calls a paid API;
// a spec that tests the live branch stubs the variable itself with `vi.stubEnv`.
process.env.MOCK_MODE = 'true'
