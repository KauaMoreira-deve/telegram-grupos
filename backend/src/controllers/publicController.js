import conexao from '../config/database.js';
import { getPopunderSettings } from '../services/settingsService.js';
import { fetchTelegramMemberCount } from '../services/telegramService.js';
import { cached } from '../utils/cache.js';
import { isValidEmail, isValidTelegramUrl, normalize } from '../utils/validation.js';

const publicSiteUrl = 'https://putarianotelegram.net';

function slugifyGroupName(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-|-$/g, '') || 'grupo';
}

function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

// Tempo de cache das consultas públicas (servidor e navegador/CDN).
const PUBLIC_CACHE_MS = 20_000;

function setPublicCache(res, seconds = 30) {
  res.setHeader('Cache-Control', `public, max-age=${seconds}, stale-while-revalidate=${seconds * 4}`);
}

function logControllerError(error) {
  console.error('Falha em uma operação pública.', { code: error.code, name: error.name });
}

function submissionPayload(body) {
  const payload = {
    id_categoria: Number(body.id_categoria),
    nome_grupo: normalize(body.nome_grupo),
    descricao_grupo: normalize(body.descricao_grupo),
    link_telegram: normalize(body.link_telegram),
    nome_contato: normalize(body.nome_contato),
    email_contato: normalize(body.email_contato).toLowerCase(),
  };

  const validLengths = payload.nome_grupo.length <= 150
    && payload.descricao_grupo.length <= 5000
    && payload.nome_contato.length <= 150
    && payload.email_contato.length <= 254;

  return Number.isSafeInteger(payload.id_categoria)
    && payload.id_categoria > 0
    && payload.nome_grupo
    && payload.descricao_grupo
    && payload.nome_contato
    && isValidEmail(payload.email_contato)
    && validLengths
    && isValidTelegramUrl(payload.link_telegram)
    ? payload
    : null;
}

const groupMetricsJoin = `
  LEFT JOIN (
    SELECT id_grupo, COUNT(*) AS accesses
    FROM tbl_acesso_grupo
    GROUP BY id_grupo
  ) a ON a.id_grupo = g.id_grupo
  LEFT JOIN (
    SELECT id_grupo, COUNT(*) AS views
    FROM tbl_visualizacao_grupo
    GROUP BY id_grupo
  ) v ON v.id_grupo = g.id_grupo
`;

const groupLikesJoin = `
  LEFT JOIN (
    SELECT id_grupo, COUNT(*) AS likes
    FROM tbl_curtida_grupo
    GROUP BY id_grupo
  ) l ON l.id_grupo = g.id_grupo
`;

const groupHashtagsJoin = `
  LEFT JOIN (
    SELECT gh.id_grupo, GROUP_CONCAT(h.nome_hashtag ORDER BY h.nome_hashtag SEPARATOR ',') AS hashtags
    FROM tbl_grupo_hashtag gh
    JOIN tbl_hashtag h ON h.id_hashtag = gh.id_hashtag
    GROUP BY gh.id_grupo
  ) h ON h.id_grupo = g.id_grupo
`;

const publicGroupFields = `
  g.id_grupo AS id, g.nome_grupo AS name, c.nome_categoria AS category,
  c.url_categoria AS categoryUrl, g.descricao_grupo AS description,
  g.url_imagem AS image, g.link_telegram AS link, g.destaque_grupo AS featured,
  g.quantidade_membros AS members, COALESCE(a.accesses, 0) AS accesses,
  COALESCE(v.views, 0) AS views,
  COALESCE(l.likes, 0) AS likes,
  DATE_FORMAT(g.data_criacao_grupo, '%d/%m/%Y') AS createdAt,
  DATE_FORMAT(g.data_criacao_grupo, '%Y-%m-%dT%H:%i:%s') AS createdAtIso,
  DATE_FORMAT(g.data_atualizacao_membros, '%d/%m/%Y %H:%i') AS membersUpdatedAt,
  COALESCE(h.hashtags, '') AS hashtags
`;

function serializePublicGroup(group) {
  return {
    ...group,
    featured: Boolean(group.featured),
    hashtags: group.hashtags ? group.hashtags.split(',') : [],
  };
}

let memberRefreshPromise = null;

async function refreshStaleMemberCounts(groupId = null) {
  if (memberRefreshPromise) return memberRefreshPromise;

  memberRefreshPromise = (async () => {
    const parameters = [];
    let whereGroup = '';
    if (groupId) {
      whereGroup = 'AND g.id_grupo = ?';
      parameters.push(groupId);
    }

    const [groups] = await conexao.execute(
      `SELECT g.id_grupo AS id, g.link_telegram AS link
       FROM tbl_grupo_telegram g
       WHERE g.status_grupo = 'ativo'
         ${whereGroup}
         AND (g.data_atualizacao_membros IS NULL OR g.data_atualizacao_membros < DATE_SUB(NOW(), INTERVAL 24 HOUR))
       ORDER BY g.data_atualizacao_membros IS NULL DESC, g.id_grupo DESC
       LIMIT 12`,
      parameters,
    );

    await Promise.allSettled(groups.map(async (group) => {
      try {
        const members = await fetchTelegramMemberCount(group.link);
        if (members === null) {
          await conexao.execute('UPDATE tbl_grupo_telegram SET data_atualizacao_membros = NOW() WHERE id_grupo = ?', [group.id]);
        } else {
          await conexao.execute(
            'UPDATE tbl_grupo_telegram SET quantidade_membros = ?, data_atualizacao_membros = NOW() WHERE id_grupo = ?',
            [members, group.id],
          );
        }
      } catch (error) {
        console.warn('Não foi possível atualizar os membros de um grupo.', {
          groupId: group.id,
          code: error.code,
          name: error.name,
        });
      }
    }));
  })().finally(() => {
    memberRefreshPromise = null;
  });

  return memberRefreshPromise;
}

export function loadPublicGroups({ refreshMembers = true } = {}) {
  // A API agenda a atualização mesmo quando o SSR já preencheu o cache do catálogo.
  // O agendamento possui o mesmo TTL e também é invalidado pelas ações administrativas.
  if (refreshMembers) {
    void cached('public:members-refresh', PUBLIC_CACHE_MS, refreshStaleMemberCounts).catch(logControllerError);
  }
  return cached('public:groups', PUBLIC_CACHE_MS, async () => {
    const [groups] = await conexao.query(`
      SELECT ${publicGroupFields}
      FROM tbl_grupo_telegram g
      JOIN tbl_categoria c ON c.id_categoria = g.id_categoria
      ${groupMetricsJoin}
      ${groupLikesJoin}
      ${groupHashtagsJoin}
      WHERE g.status_grupo = 'ativo' AND c.status_categoria = 'ativo'
      ORDER BY g.destaque_grupo DESC, g.id_grupo DESC
    `);
    return groups.map(serializePublicGroup);
  });
}

export const getPublicGroups = async (_req, res) => {
  try {
    const groups = await loadPublicGroups();
    setPublicCache(res);
    res.json(groups);
  } catch (error) {
    logControllerError(error);
    res.status(500).json({ erro: 'Erro ao buscar grupos públicos.' });
  }
};

export const getSitemap = async (_req, res) => {
  try {
    const [groupsResult, categoriesResult] = await Promise.all([
      conexao.query(`
        SELECT g.id_grupo AS id, g.nome_grupo AS name
        FROM tbl_grupo_telegram g
        JOIN tbl_categoria c ON c.id_categoria = g.id_categoria
        WHERE g.status_grupo = 'ativo' AND c.status_categoria = 'ativo'
        ORDER BY g.id_grupo DESC
      `),
      conexao.query(`
        SELECT DISTINCT c.url_categoria AS url
        FROM tbl_categoria c
        JOIN tbl_grupo_telegram g ON g.id_categoria = c.id_categoria
        WHERE c.status_categoria = 'ativo' AND g.status_grupo = 'ativo'
        ORDER BY c.url_categoria
      `),
    ]);

    // Não há data confiável de edição dos grupos: criação não representa lastmod.
    const urls = [
      { path: '/', changeFrequency: 'daily', priority: '1.0' },
      { path: '/categorias', changeFrequency: 'daily', priority: '0.8' },
      { path: '/como-entrar-em-grupos-telegram', changeFrequency: 'monthly', priority: '0.6' },
      { path: '/perguntas-frequentes', changeFrequency: 'monthly', priority: '0.6' },
      { path: '/sobre', changeFrequency: 'monthly', priority: '0.5' },
      { path: '/adicionar-grupo', changeFrequency: 'monthly', priority: '0.6' },
      { path: '/termos-de-uso', changeFrequency: 'monthly', priority: '0.3' },
      ...categoriesResult[0].map((category) => ({
        path: `/categorias/${encodeURIComponent(category.url)}`,
        changeFrequency: 'daily',
        priority: '0.8',
      })),
      ...groupsResult[0].map((group) => ({
        path: `/grupos/${encodeURIComponent(slugifyGroupName(group.name))}-${group.id}`,
        changeFrequency: 'weekly',
        priority: '0.7',
      })),
    ];

    const uniqueUrls = [...new Map(urls.map((url) => [url.path, url])).values()];
    const entries = uniqueUrls.map((url) => [
      '  <url>',
      `    <loc>${escapeXml(new URL(url.path, publicSiteUrl).toString())}</loc>`,
      `    <changefreq>${url.changeFrequency}</changefreq>`,
      `    <priority>${url.priority}</priority>`,
      '  </url>',
    ].filter(Boolean).join('\n')).join('\n');

    // Revalida cada consulta para refletir inclusões, exclusões e grupos desativados.
    res.setHeader('Cache-Control', 'no-cache');
    res.type('application/xml').send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${entries}\n</urlset>\n`);
  } catch (error) {
    logControllerError(error);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Retry-After', '120');
    res.status(503).type('text/plain').send('Não foi possível gerar o sitemap.');
  }
};

export async function findPublicGroup(groupId) {
  const [groups] = await conexao.execute(
      `SELECT ${publicGroupFields}
       FROM tbl_grupo_telegram g
       JOIN tbl_categoria c ON c.id_categoria = g.id_categoria
       ${groupMetricsJoin}
       ${groupLikesJoin}
       ${groupHashtagsJoin}
       WHERE g.id_grupo = ? AND g.status_grupo = 'ativo' AND c.status_categoria = 'ativo'`,
    [groupId],
  );
  return groups.length ? serializePublicGroup(groups[0]) : null;
}

export const getPublicGroupById = async (req, res) => {
  try {
    void refreshStaleMemberCounts(req.params.id).catch(logControllerError);
    const group = await findPublicGroup(req.params.id);
    if (!group) return res.status(404).json({ erro: 'Grupo não encontrado.' });
    res.json(group);
  } catch (error) {
    logControllerError(error);
    res.status(500).json({ erro: 'Erro ao buscar grupo público.' });
  }
};

// Compartilha as consultas públicas com o SSR sem executar ações de escrita.
export function loadPublicStats() {
  return cached('public:stats', PUBLIC_CACHE_MS, async () => {
    const [groupsResult, categoriesResult, accessesResult] = await Promise.all([
      conexao.query(`
        SELECT COUNT(*) AS totalGroups, COALESCE(SUM(g.quantidade_membros), 0) AS totalMembers
        FROM tbl_grupo_telegram g
        JOIN tbl_categoria c ON c.id_categoria = g.id_categoria
        WHERE g.status_grupo = 'ativo' AND c.status_categoria = 'ativo'
      `),
      conexao.query(`
        SELECT COUNT(*) AS totalCategories
        FROM tbl_categoria c
        WHERE c.status_categoria = 'ativo'
          AND EXISTS (
            SELECT 1 FROM tbl_grupo_telegram g
            WHERE g.id_categoria = c.id_categoria AND g.status_grupo = 'ativo'
          )
      `),
      conexao.query(`
        SELECT COUNT(*) AS totalAccesses
        FROM tbl_acesso_grupo a
        JOIN tbl_grupo_telegram g ON g.id_grupo = a.id_grupo
        JOIN tbl_categoria c ON c.id_categoria = g.id_categoria
        WHERE g.status_grupo = 'ativo' AND c.status_categoria = 'ativo'
      `),
    ]);

    return {
      totalGroups: groupsResult[0][0].totalGroups,
      totalMembers: groupsResult[0][0].totalMembers,
      totalCategories: categoriesResult[0][0].totalCategories,
      totalAccesses: accessesResult[0][0].totalAccesses,
    };
  });
}

export const getPublicStats = async (_req, res) => {
  try {
    const stats = await loadPublicStats();
    setPublicCache(res);
    res.json(stats);
  } catch (error) {
    logControllerError(error);
    res.status(500).json({ erro: 'Erro ao buscar estatísticas públicas.' });
  }
};

export function loadPublicCategories() {
  return cached('public:categories', PUBLIC_CACHE_MS, async () => {
    const [categories] = await conexao.query(`SELECT c.id_categoria AS id, c.nome_categoria AS name, c.url_categoria AS url, c.headline_categoria AS headline, c.subheadline_categoria AS subheadline, COUNT(g.id_grupo) AS groupCount FROM tbl_categoria c LEFT JOIN tbl_grupo_telegram g ON g.id_categoria = c.id_categoria AND g.status_grupo = 'ativo' WHERE c.status_categoria = 'ativo' GROUP BY c.id_categoria HAVING groupCount > 0 ORDER BY c.nome_categoria`);
    return categories.map((category) => ({ ...category, groupCount: Number(category.groupCount) || 0 }));
  });
}

export const getPublicCategories = async (_req, res) => {
  try {
    const categories = await loadPublicCategories();
    setPublicCache(res);
    res.json(categories);
  } catch (error) {
    logControllerError(error);
    res.status(500).json({ erro: 'Erro ao buscar categorias públicas.' });
  }
};

export const getSubmissionCategories = async (_req, res) => {
  try {
    const [categories] = await conexao.query(`
      SELECT id_categoria AS id, nome_categoria AS name, url_categoria AS url
      FROM tbl_categoria
      WHERE status_categoria = 'ativo'
      ORDER BY nome_categoria
    `);
    res.json(categories);
  } catch (error) {
    logControllerError(error);
    res.status(500).json({ erro: 'Erro ao buscar categorias.' });
  }
};

export function loadFooterCatalog() {
  return cached('public:footer', PUBLIC_CACHE_MS, async () => {
    const [categories, hashtags] = await Promise.all([
      conexao.query(`
        SELECT DISTINCT c.id_categoria AS id, c.nome_categoria AS name, c.url_categoria AS url
        FROM tbl_categoria c
        JOIN tbl_grupo_telegram g ON g.id_categoria = c.id_categoria
        WHERE c.status_categoria = 'ativo' AND g.status_grupo = 'ativo'
        ORDER BY c.nome_categoria
      `),
      conexao.query(`
        SELECT DISTINCT h.nome_hashtag AS name
        FROM tbl_hashtag h
        JOIN tbl_grupo_hashtag gh ON gh.id_hashtag = h.id_hashtag
        JOIN tbl_grupo_telegram g ON g.id_grupo = gh.id_grupo
        JOIN tbl_categoria c ON c.id_categoria = g.id_categoria
        WHERE g.status_grupo = 'ativo' AND c.status_categoria = 'ativo'
        ORDER BY h.nome_hashtag
      `),
    ]);
    return { categories: categories[0], hashtags: hashtags[0].map((hashtag) => hashtag.name) };
  });
}

export const getFooterCatalog = async (_req, res) => {
  try {
    const catalog = await loadFooterCatalog();
    setPublicCache(res, 300);
    res.json(catalog);
  } catch (error) {
    logControllerError(error);
    res.status(500).json({ erro: 'Erro ao buscar o catalogo do rodape.' });
  }
};

export const createGroupSubmission = async (req, res) => {
  const submission = submissionPayload(req.body);
  if (!submission) return res.status(400).json({ erro: 'Preencha os campos obrigatorios com dados validos.' });

  const connection = await conexao.getConnection();
  try {
    await connection.beginTransaction();
    const [[category]] = await connection.execute(
      "SELECT id_categoria FROM tbl_categoria WHERE id_categoria = ? AND status_categoria = 'ativo' FOR UPDATE",
      [submission.id_categoria],
    );
    if (!category) {
      await connection.rollback();
      return res.status(400).json({ erro: 'Selecione uma categoria ativa.' });
    }

    const [[existing]] = await connection.execute(
      `SELECT 1 AS found
       FROM tbl_grupo_telegram WHERE link_telegram = ?
       UNION ALL
       SELECT 1 AS found FROM tbl_solicitacao_grupo
       WHERE link_telegram = ? AND status_solicitacao = 'pendente'
       LIMIT 1`,
      [submission.link_telegram, submission.link_telegram],
    );
    if (existing) {
      await connection.rollback();
      return res.status(409).json({ erro: 'Este grupo ja esta cadastrado ou aguardando analise.' });
    }

    const [result] = await connection.execute(
      `INSERT INTO tbl_solicitacao_grupo
       (id_categoria, nome_grupo, descricao_grupo, link_telegram, nome_contato, email_contato)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        submission.id_categoria,
        submission.nome_grupo,
        submission.descricao_grupo,
        submission.link_telegram,
        submission.nome_contato,
        submission.email_contato,
      ],
    );
    await connection.commit();
    res.status(201).json({ id: result.insertId, mensagem: 'Grupo enviado para analise. Avisaremos pelo e-mail informado.' });
  } catch (error) {
    await connection.rollback();
    logControllerError(error);
    res.status(500).json({ erro: 'Nao foi possivel enviar o grupo. Tente novamente.' });
  } finally {
    connection.release();
  }
};

export const registerGroupAccess = async (req, res) => {
  try {
    const [group] = await conexao.execute("SELECT id_grupo FROM tbl_grupo_telegram WHERE id_grupo = ? AND status_grupo = 'ativo'", [req.params.id]);
    if (!group.length) return res.status(404).json({ erro: 'Grupo não encontrado.' });
    const visitorId = normalize(req.query.visitorId);
    await conexao.execute('INSERT INTO tbl_acesso_grupo (id_grupo, identificador_visitante) VALUES (?, ?)', [req.params.id, /^[a-zA-Z0-9-]{16,64}$/.test(visitorId) ? visitorId : null]);
    res.status(201).json({ mensagem: 'Acesso registrado.' });
  } catch (error) {
    logControllerError(error);
    res.status(500).json({ erro: 'Erro ao registrar acesso.' });
  }
};

// Conta quem abriu a página do grupo, antes de decidir entrar no Telegram.
export const registerGroupView = async (req, res) => {
  try {
    const [group] = await conexao.execute("SELECT id_grupo FROM tbl_grupo_telegram WHERE id_grupo = ? AND status_grupo = 'ativo'", [req.params.id]);
    if (!group.length) return res.status(404).json({ erro: 'Grupo não encontrado.' });
    const visitorId = normalize(req.query.visitorId);
    await conexao.execute('INSERT INTO tbl_visualizacao_grupo (id_grupo, identificador_visitante) VALUES (?, ?)', [req.params.id, /^[a-zA-Z0-9-]{16,64}$/.test(visitorId) ? visitorId : null]);
    res.status(201).json({ mensagem: 'Visualização registrada.' });
  } catch (error) {
    logControllerError(error);
    res.status(500).json({ erro: 'Erro ao registrar visualização.' });
  }
};

export const registerGroupLike = async (req, res) => {
  const visitorId = normalize(req.body?.visitorId);
  if (!/^[a-zA-Z0-9-]{16,64}$/.test(visitorId)) {
    return res.status(400).json({ erro: 'Identificador de visitante invalido.' });
  }

  try {
    const [groups] = await conexao.execute(
      "SELECT id_grupo FROM tbl_grupo_telegram WHERE id_grupo = ? AND status_grupo = 'ativo'",
      [req.params.id],
    );
    if (!groups.length) return res.status(404).json({ erro: 'Grupo nao encontrado.' });

    const [result] = await conexao.execute(
      'INSERT IGNORE INTO tbl_curtida_grupo (id_grupo, identificador_visitante) VALUES (?, ?)',
      [req.params.id, visitorId],
    );
    const [[count]] = await conexao.execute(
      'SELECT COUNT(*) AS likes FROM tbl_curtida_grupo WHERE id_grupo = ?',
      [req.params.id],
    );

    res.status(result.affectedRows ? 201 : 200).json({ likes: count.likes, liked: true });
  } catch (error) {
    logControllerError(error);
    res.status(500).json({ erro: 'Erro ao registrar curtida.' });
  }
};

export const getGroupLikeStatus = async (req, res) => {
  const visitorId = normalize(req.query.visitorId);
  if (!/^[a-zA-Z0-9-]{16,64}$/.test(visitorId)) {
    return res.status(400).json({ erro: 'Identificador de visitante invalido.' });
  }

  try {
    const [[group]] = await conexao.execute(
      "SELECT id_grupo FROM tbl_grupo_telegram WHERE id_grupo = ? AND status_grupo = 'ativo'",
      [req.params.id],
    );
    if (!group) return res.status(404).json({ erro: 'Grupo nao encontrado.' });

    const [[status]] = await conexao.execute(
      `SELECT COUNT(*) AS likes,
        COALESCE(MAX(identificador_visitante = ?), 0) AS liked
       FROM tbl_curtida_grupo
       WHERE id_grupo = ?`,
      [visitorId, req.params.id],
    );
    res.json({ likes: Number(status.likes) || 0, liked: Boolean(status.liked) });
  } catch (error) {
    logControllerError(error);
    res.status(500).json({ erro: 'Erro ao consultar curtidas.' });
  }
};

// Limite de grupos por consulta em lote; uma página pública lista bem menos que isso.
export const maxLikeStatusBatchSize = 100;

// Consulta as curtidas de vários grupos de uma vez, evitando uma requisição por card.
export const getGroupsLikeStatus = async (req, res) => {
  const visitorId = normalize(req.query.visitorId);
  if (!/^[a-zA-Z0-9-]{16,64}$/.test(visitorId)) {
    return res.status(400).json({ erro: 'Identificador de visitante invalido.' });
  }

  const rawIds = normalize(req.query.ids).split(',').map((id) => id.trim());
  if (!rawIds.length || rawIds.some((id) => !/^[1-9]\d{0,18}$/.test(id))) {
    return res.status(400).json({ erro: 'Lista de grupos invalida.' });
  }
  const ids = [...new Set(rawIds)];
  if (ids.length > maxLikeStatusBatchSize) {
    return res.status(400).json({ erro: `Consulte no maximo ${maxLikeStatusBatchSize} grupos por vez.` });
  }

  try {
    const [rows] = await conexao.execute(
      `SELECT g.id_grupo AS id,
        COUNT(l.id_curtida) AS likes,
        COALESCE(MAX(l.identificador_visitante = ?), 0) AS liked
       FROM tbl_grupo_telegram g
       LEFT JOIN tbl_curtida_grupo l ON l.id_grupo = g.id_grupo
       WHERE g.status_grupo = 'ativo' AND g.id_grupo IN (${ids.map(() => '?').join(', ')})
       GROUP BY g.id_grupo`,
      [visitorId, ...ids],
    );
    // Grupos inexistentes ou inativos ficam fora da resposta, como o 404 da consulta individual.
    const statuses = Object.fromEntries(rows.map((row) => [
      String(row.id),
      { likes: Number(row.likes) || 0, liked: Boolean(Number(row.liked)) },
    ]));
    res.json({ statuses });
  } catch (error) {
    logControllerError(error);
    res.status(500).json({ erro: 'Erro ao consultar curtidas.' });
  }
};

export const getPublicSettings = async (_req, res) => {
  try {
    const popunder = await getPopunderSettings();
    setPublicCache(res, 60);
    res.json({ popunder: { enabled: popunder.enabled, mode: popunder.mode, links: popunder.links } });
  } catch (error) {
    logControllerError(error);
    res.status(500).json({ erro: 'Erro ao buscar configurações públicas.' });
  }
};
