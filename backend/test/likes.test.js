import assert from 'node:assert/strict';
import { after, afterEach, mock, test } from 'node:test';
import conexao from '../src/config/database.js';
import { getGroupsLikeStatus, maxLikeStatusBatchSize } from '../src/controllers/publicController.js';

// Todas as consultas são interceptadas; estes testes não usam banco real.
const visitorId = '0f8e7d6c-5b4a-4321-9876-0123456789ab';

afterEach(() => { mock.restoreAll(); });
after(async () => { await conexao.end(); });

function responseRecorder() {
  const response = { statusCode: 200, body: null };
  return Object.assign(response, {
    status(code) { this.statusCode = code; return this; },
    json(value) { this.body = value; return this; },
  });
}

async function likeStatus(query) {
  const response = responseRecorder();
  await getGroupsLikeStatus({ query }, response);
  return response;
}

test('consulta em lote devolve as curtidas de todos os grupos em uma única consulta', async () => {
  const execute = mock.method(conexao, 'execute', async () => [[
    { id: 41, likes: 3, liked: 1 },
    { id: 42, likes: 0, liked: 0 },
  ], []]);

  const response = await likeStatus({ visitorId, ids: '41,42,41,99' });

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.body, {
    statuses: {
      41: { likes: 3, liked: true },
      42: { likes: 0, liked: false },
    },
  });
  assert.equal(execute.mock.callCount(), 1, 'uma consulta ao banco para todos os grupos');
  const [sql, params] = execute.mock.calls[0].arguments;
  assert.match(sql, /status_grupo = 'ativo'/, 'somente grupos ativos entram na resposta');
  assert.match(sql, /IN \(\?, \?, \?\)/, 'ids repetidos são consultados uma vez, sempre por parâmetro');
  assert.deepEqual(params, [visitorId, '41', '42', '99']);
});

test('consulta em lote rejeita visitante ou lista de grupos inválidos sem tocar no banco', async () => {
  const execute = mock.method(conexao, 'execute', async () => { throw new Error('não deveria consultar o banco'); });
  const tooMany = Array.from({ length: maxLikeStatusBatchSize + 1 }, (_, index) => index + 1).join(',');
  const invalidRequests = [
    { ids: '41' },
    { visitorId: 'curto', ids: '41' },
    { visitorId },
    { visitorId, ids: '' },
    { visitorId, ids: '41,abc' },
    { visitorId, ids: '0' },
    { visitorId, ids: '41,' },
    { visitorId, ids: '41;DROP TABLE tbl_curtida_grupo' },
    { visitorId, ids: tooMany },
  ];

  for (const query of invalidRequests) {
    const response = await likeStatus(query);
    assert.equal(response.statusCode, 400, `deveria recusar ${JSON.stringify(query).slice(0, 80)}`);
    assert.equal(typeof response.body.erro, 'string');
  }
  assert.equal(execute.mock.callCount(), 0);
});

test('consulta em lote não expõe detalhes de falha do banco', async () => {
  mock.method(conexao, 'execute', async () => { throw new Error('detalhe interno do banco'); });
  mock.method(console, 'error', () => {});

  const response = await likeStatus({ visitorId, ids: '41' });

  assert.equal(response.statusCode, 500);
  assert.deepEqual(response.body, { erro: 'Erro ao consultar curtidas.' });
});
