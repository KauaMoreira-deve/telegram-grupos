import assert from 'node:assert/strict';
import { after, afterEach, mock, test } from 'node:test';
import conexao from '../src/config/database.js';
import { registerGroupView } from '../src/controllers/publicController.js';

// Todas as consultas são interceptadas; estes testes não usam banco real.
const visitorId = '0f8e7d6c-5b4a-4321-9876-0123456789ab';

afterEach(() => { mock.restoreAll(); });
after(async () => { await conexao.end(); });

async function registerView(query, groupRows) {
  const execute = mock.method(conexao, 'execute', async (sql) => [/^SELECT/.test(sql) ? groupRows : {}, []]);
  const response = {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(value) { this.body = value; return this; },
  };
  await registerGroupView({ params: { id: '41' }, query }, response);
  return { response, calls: execute.mock.calls.map((call) => call.arguments) };
}

test('abrir a página de um grupo registra a visualização separada dos acessos', async () => {
  const { response, calls } = await registerView({ visitorId }, [{ id_grupo: 41 }]);
  assert.equal(response.statusCode, 201);
  assert.match(calls[1][0], /INSERT INTO tbl_visualizacao_grupo/);
  assert.deepEqual(calls[1][1], ['41', visitorId]);
});

test('identificador inválido não impede a contagem e não é gravado', async () => {
  const { response, calls } = await registerView({ visitorId: '<script>' }, [{ id_grupo: 41 }]);
  assert.equal(response.statusCode, 201);
  assert.deepEqual(calls[1][1], ['41', null]);
});

test('grupo inexistente ou inativo não registra visualização', async () => {
  const { response, calls } = await registerView({ visitorId }, []);
  assert.equal(response.statusCode, 404);
  assert.equal(calls.length, 1);
});
