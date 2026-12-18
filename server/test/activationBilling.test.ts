import assert from 'node:assert/strict';
import test from 'node:test';
import router from '../src/routes/applications.js';
import { pool } from '../src/db.js';

const route = router.stack.find(l => l.route?.path === '/applications/:applicationId/activate')!.route;

test('activation creates billing history atomically', async t => {
  async function run(body: Record<string, unknown>, failRate = false) {
    const calls: { sql: string; values: any[] }[] = [];
    const application = { legacy_source: 'import', status: 'match_review', name: 'Test customer', package_id: 5, monthly_fee: '5000.00' };
    const client = {
      async query(sql: string, values: any[] = []) {
        calls.push({ sql, values });
        if (sql.includes('INSERT INTO public.customer_rate_history') && failRate) throw new Error('rate write failed');
        if (sql.includes('FROM public.applications')) return { rows: [application] };
        if (sql.includes('FROM public.packages')) return { rows: [{ package_id: 5, service_type: 'internet' }] };
        if (sql.includes('NEXTVAL')) return { rows: [{ customer_id: 20001 }] };
        if (sql.includes('FROM public.customers') && !sql.includes('INSERT INTO')) return { rows: [{ customer_id: 42, account_group_id: 9 }] };
        return { rows: [], rowCount: 1 };
      },
      release() {},
    };
    const connect = t.mock.method(pool, 'connect', async () => client as any);
    const query = t.mock.method(pool, 'query', async () => ({ rows: [application] }) as any);
    const log = t.mock.method(console, 'error', () => {});
    let status = 200;
    let payload: any;
    const req = { params: { applicationId: '123' }, body, session: { employee: { employeeId: 7, firstName: 'Test', lastName: 'Staff', role: 'admin' } } };
    const res = { status(code: number) { status = code; return this; }, json(value: unknown) { payload = value; return this; } };
    try { await route.stack.at(-1)!.handle(req, res); }
    finally { connect.mock.restore(); query.mock.restore(); log.mock.restore(); }
    return { calls, status, payload };
  }

  for (const body of [
    { createNew: true, activationDate: '2026-12-18', monthlyFee: '5750.00' },
    { createNew: true },
    { additionalServiceForCustomerId: 42 },
  ]) {
    await t.test(`new account has an initial rate: ${JSON.stringify(body)}`, async () => {
      const result = await run(body);
      assert.equal(result.status, 200);
      assert.equal(result.payload.createdCustomer, true);
      const customer = result.calls.findIndex(c => c.sql.includes('INSERT INTO public.customers'));
      const rate = result.calls.findIndex(c => c.sql.includes('INSERT INTO public.customer_rate_history'));
      const commit = result.calls.findIndex(c => c.sql === 'COMMIT');
      assert.ok(customer >= 0 && rate > customer && commit > rate);
      assert.deepEqual(result.calls[rate].values, [20001, 'Initial rate at activation from application #123', 7]);
      assert.match(result.calls[rate].sql, /SELECT customer_id, package_id, monthly_fee, activation_date/);
      assert.match(result.calls[rate].sql, /FALSE, 'activation-rate:'/);
      assert.equal(result.calls[customer].values[10], body.monthlyFee ?? '5000.00');
      assert.equal(result.calls[customer].values[12], body.activationDate ?? '');
    });
  }
  await t.test('rate failure rolls back activation instead of creating an unbillable account', async () => {
    const result = await run({ createNew: true }, true);
    assert.equal(result.status, 500);
    assert.ok(result.calls.some(c => c.sql === 'ROLLBACK'));
    assert.ok(!result.calls.some(c => c.sql === 'COMMIT'));
    assert.ok(!result.calls.some(c => c.sql.includes('UPDATE public.applications')));
  });
  await t.test('linking an existing customer does not rewrite its rate history', async () => {
    const result = await run({ customerId: 42 });
    assert.equal(result.status, 200);
    assert.equal(result.payload.createdCustomer, false);
    assert.ok(!result.calls.some(c => c.sql.includes('INSERT INTO public.customer_rate_history')));
  });
});
