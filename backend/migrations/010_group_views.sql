-- Visualizações da página de cada grupo (nome, descrição etc.), separadas dos cliques em "Entrar no grupo".
CREATE TABLE IF NOT EXISTS tbl_visualizacao_grupo (
  id_visualizacao BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  id_grupo BIGINT UNSIGNED NOT NULL,
  identificador_visitante VARCHAR(64) NULL,
  data_visualizacao DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id_visualizacao),
  KEY idx_visualizacao_grupo (id_grupo),
  CONSTRAINT fk_visualizacao_grupo FOREIGN KEY (id_grupo)
    REFERENCES tbl_grupo_telegram (id_grupo) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
