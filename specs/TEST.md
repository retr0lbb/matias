# Unit Testing Spec (NestJS + Vitest)

This document instructs the coding agent on how to write **unit tests** for this NestJS backend. Follow it strictly whenever asked to create or update tests.

## 1. Scope

- Write **unit tests only**.
- **Only test the class(es)/file(s) explicitly requested.** Do not add, extend or "helpfully" fix tests for other classes (controllers, modules, other services) unless the user asks for them. If a related spec is broken and blocks the suite, **report it and ask** before touching it.
- **Do NOT write integration or e2e tests** for now. This means:
  - No `supertest`, no booting the full app (`app.init()`), no HTTP requests.
  - No real database, cache, queue, filesystem or network access.
  - No importing real modules that wire up infrastructure (e.g. `TypeOrmModule`, `PrismaModule`, `DrizzleModule`, `ConfigModule.forRoot()`).
- One spec file tests **one class**. Everything the class depends on is mocked.

## 2. Tooling

- Test runner: **Vitest** (already configured in `vitest.config.ts`, `globals: true`).
- Mocking API: **`vi`** (`vi.fn()`, `vi.mocked()`, `vi.spyOn()`, `vi.clearAllMocks()`, `vi.useFakeTimers()`). **Do not use the `jest.*` API** — this project does not use Jest.
- Use `@nestjs/testing` (`Test.createTestingModule`) to build the unit under test.
- Do not add new testing libraries without asking. Use only what is already in `package.json`.
- Globals are enabled: `describe`, `it`, `expect`, `beforeEach`, `afterEach` and `vi` are available without imports. Import types (`Mock`, `Mocked`, `MockedFunction`) with `import type { ... } from 'vitest'`.

## 3. File location and naming

- Place the spec **next to the file under test**.
- Name it `<original-file-name>.spec.ts`.

```
src/users/users.service.ts
src/users/users.service.spec.ts
```

## 4. Language

- All test names (`describe`, `it`), comments and descriptions are written in **English**.

## 5. Structure of a spec file

Use this structure:

```ts
import { Test, TestingModule } from '@nestjs/testing';
import type { MockedFunction } from 'vitest';
import { UsersService } from './users.service.js';
import { UsersRepository } from './users.repository.js';

const createRepositoryMock = () => ({
  findById: vi.fn() as unknown as MockedFunction<UsersRepository['findById']>,
  save: vi.fn() as unknown as MockedFunction<UsersRepository['save']>,
});

describe('UsersService', () => {
  let service: UsersService;
  let repository: ReturnType<typeof createRepositoryMock>;

  beforeEach(async () => {
    repository = createRepositoryMock();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        UsersService,
        { provide: UsersRepository, useValue: repository },
      ],
    }).compile();

    service = module.get(UsersService);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe('findById', () => {
    it('should return the user when it exists', async () => {
      // Arrange
      repository.findById.mockResolvedValue(user);

      // Act
      const result = await service.findById('id');

      // Assert
      expect(result).toEqual(user);
      expect(repository.findById).toHaveBeenCalledWith('id');
    });

    it('should throw NotFoundException when the user does not exist', async () => {
      repository.findById.mockResolvedValue(null);

      await expect(service.findById('id')).rejects.toThrow(NotFoundException);
    });
  });
});
```

Rules:

- One top-level `describe` named after the class.
- One nested `describe` per **public method**.
- Use `Test.createTestingModule` with providers `{ provide: Token, useValue: <mock> }` for every dependency.
- Rebuild the module (and the mocks) in `beforeEach` so each test is isolated.
- Call `vi.clearAllMocks()` in `afterEach`.
- Follow **Arrange / Act / Assert**, separated by blank lines. Comments marking the phases are optional.
- Type mocks with `vitest` types (`Mock`, `Mocked<T>`, `MockedFunction<T>`). A typed factory that returns `MockedFunction<Owner['method']>` is preferred: it keeps type safety **and** avoids the `typescript(unbound-method)` lint warning that `Mocked<T>` on a class reference produces.
- Import local modules with the `.js` extension (the project uses `module: nodenext`).
- Prefer one logical behavior per `it`. A test name must describe behavior: `should <expected result> when <condition>`.

## 6. Mocking rules

- Mock **every** collaborator: repositories, other services, HTTP clients, loggers, config services, queues, event emitters, database clients, etc.
- Mock only the methods the class under test actually uses.
- Never call the real implementation of a dependency.
- For chained builders (e.g. Drizzle/query builders), mock the chain explicitly and make the awaitable end resolve:
  ```ts
  const db = { select: vi.fn(), from: vi.fn(), where: vi.fn() } as unknown as DbMock;
  db.select.mockReturnValue(db);
  db.from.mockReturnValue(db);
  db.where.mockResolvedValue([]);
  ```
  For Nest-injected non-class tokens (e.g. `getDrizzleToken()` from `@nestjs/drizzle`), use the exported token function as the `provide` value.
- For time, randomness and UUIDs, make them deterministic:
  - `vi.useFakeTimers()` + `vi.setSystemTime(...)` and restore with `vi.useRealTimers()`.
  - `vi.spyOn(...)` for `Math.random`, `crypto.randomUUID`, etc. Restore with `vi.restoreAllMocks()`.
- For `ConfigService`, mock `get`/`getOrThrow` with the values the test needs.
- Do not mock the class under test itself, and do not mock pure helper functions that are part of the class's own logic.
- Do not use `any` to silence type errors in mocks. Use `Partial<T>`, `Mocked<T>`, `MockedFunction<T>` or a typed factory.

## 7. What to cover (safety net)

Tests are a **safety net**, not a line-by-line mirror of the class. Before writing tests, read the class and list its public methods and failure paths. Cover:

- Every `throw` and `catch`, and every dependency reject: assert the exception type (and message/payload when meaningful) and what is returned, wrapped or rethrown.
- Compensation and cleanup paths (rollbacks, refunds, releasing resources after a failure).
- Real boundaries **once** (limit−1 and limit), using `it.each`.
- Return value shape and values (`toEqual` / `toMatchObject`), including fields that must be **absent** (e.g. password hash never returned).
- Data sent to external services (payloads, amounts, identifiers), since that is the contract with the outside world.
- Values written to the DB (e.g. an inserted status) and WHERE clauses that scope by owner or decide what counts against a limit, when the fake does not enforce them.
- Guards, pipes, interceptors and filters: test their own logic in isolation (e.g. call `canActivate` with a mocked `ExecutionContext`).
- Controllers (only when explicitly in scope): test that they delegate to the service and return/propagate its result. Do **not** test HTTP behavior, routing or serialization.

Async: use `await expect(...).rejects.toThrow(...)`. Never leave a promise unawaited.

**Do not test**

- Lookup-by-id / filter arguments already implied by a behavior test.
- Call counts or call order, unless order is the contract.
- `not.toHaveBeenCalled`, unless the absence is a guarantee.
- DI wiring, decorator metadata, module imports, or "should be defined".
- Logs, unless they are the only signal of an orphaned resource.
- Per-field duplicated boundaries (test the boundary once, not for each field).

## 8. Assertions

- Be specific: prefer `toEqual`, `toBe`, `toHaveBeenCalledWith` and `rejects.toThrow(SpecificError)` over loose checks like `toBeTruthy()`.
- Every test must contain at least one meaningful assertion.
- Do not assert on implementation details that would break on a harmless refactor (e.g. private method calls). Test through the public API.
- A test must fail on a behavior regression and pass on a behavior-preserving refactor.
- Do not use snapshot tests unless explicitly asked.

## Shared test helpers

When a spec's scaffolding (mock factories, builders, fixtures) exceeds ~100 lines, move it to `<file>.testing.ts` next to the spec (e.g. `subscription.service.testing.ts`). Such files are excluded from the build via `tsconfig.build.json`.

## 9. Test data

- Create small typed factory functions or constants at the top of the spec (e.g. `buildUser(overrides?: Partial<User>)`).
- Use clearly fake data. Never use real personal data, secrets or production IDs.
- Keep data minimal: only set the fields the test cares about.

## 10. Things to avoid

- Writing tests for classes the user did not ask for.
- Real I/O of any kind (DB, HTTP, filesystem, Redis, queues).
- The `jest.*` API (use `vi.*`).
- `setTimeout`/sleeps to wait for things. Use fake timers or awaited promises.
- Tests that depend on execution order or share mutable state between `it` blocks.
- `it.only`, `describe.only`, `xit`, `it.skip` left in committed code.
- `console.log` in tests.
- Modifying the source file under test just to make it testable, unless asked. If the class is genuinely untestable (e.g. hard-coded `new` of a dependency), **stop and report it** instead of working around it.
- Copy-pasted tests with only the name changed. Use `it.each` / `describe.each` for tabular cases.

## 11. Workflow for the agent

1. Confirm the exact class(es)/file(s) in scope. Only test those; do not expand the scope on your own.
2. Read the class under test and its direct dependencies' types/signatures.
3. If a spec already exists for the file, record the coverage baseline before changing it: `npx vitest run <spec> --coverage --coverage.include=<source file>`. For a new class with no spec, the baseline is n/a.
4. List public methods and, for each one, its failure paths (every `throw`/`catch`/dependency reject) and essential edge cases.
5. Write the spec following sections 5-9.
6. Run only that spec: `npx vitest run path/to/file.spec.ts`.
7. Check coverage for that file: `npx vitest run path/to/file.spec.ts --coverage` (scope the report to the file under test if needed via `--coverage.include`). Compare against the coverage baseline measured before your change; any lost branch must be listed and either covered or justified. There is no numeric threshold.
8. Fix failures. If a test reveals what looks like a **bug in the source**, do not change the source silently: report it and either leave the test failing with a clear note or ask how to proceed.
9. If a pre-existing spec fails for reasons unrelated to the requested work, **report it** and ask before fixing it.
10. Run the full unit suite (`npm test`) to confirm nothing else broke, `npm run lint` and `npx tsc --noEmit`.
11. Mutation check: for each money/ownership/limit rule, temporarily break it in the source and confirm a test fails; revert.
12. Summarize: which file was tested, how many tests were added, which edge cases were covered, and anything that could not be covered and why.

## 12. Definition of done

- [ ] Only the requested class(es)/file(s) were tested.
- [ ] Spec file is next to the source file and named `*.spec.ts`.
- [ ] All dependencies mocked via `Test.createTestingModule`.
- [ ] Every public method has its own `describe`.
- [ ] Every failure path covered; no lost branch vs baseline unless justified.
- [ ] No integration/e2e tests, no real I/O.
- [ ] Vitest `vi.*` API is used (no `jest.*`).
- [ ] Test names are in English and describe behavior.
- [ ] `npx vitest run <file>` passes, and the full suite (`npm test`) still passes.
- [ ] No lint (`npm run lint`) or type (`npx tsc --noEmit`) errors in the new spec.
