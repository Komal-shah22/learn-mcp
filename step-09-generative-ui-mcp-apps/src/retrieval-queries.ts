/**
 * All business SQL for search by meaning lives here, next to the sales SQL, so
 * `npm run db:check-queries` can see it. Every statement names `org_id = $1`
 * itself; row-level security is the second lock, not the only one.
 */

export const POLICY_DOCUMENT_UPSERT_SQL = `
  INSERT INTO policy_documents (org_id, document_id, title, updated_at, updated_by)
  VALUES ($1, $2, $3, NOW(), $4)
  ON CONFLICT (org_id, document_id) DO UPDATE SET
    title = EXCLUDED.title,
    updated_at = NOW(),
    updated_by = EXCLUDED.updated_by
`;

export const POLICY_PASSAGE_DELETE_SQL = `
  DELETE FROM policy_passages
  WHERE org_id = $1 AND document_id = $2
`;

export const POLICY_PASSAGE_INSERT_SQL = `
  INSERT INTO policy_passages (org_id, document_id, line_no, content, embedding)
  VALUES ($1, $2, $3, $4, $5::vector)
`;

export const POLICY_SEARCH_SQL = `
  SELECT
    pp.document_id AS "documentId",
    pd.title AS "title",
    pp.line_no AS "line",
    pp.content AS "content",
    1 - (pp.embedding <=> $2::vector) AS "similarity"
  FROM policy_passages pp
  JOIN policy_documents pd
    ON pd.org_id = pp.org_id AND pd.document_id = pp.document_id
  WHERE pp.org_id = $1
  ORDER BY pp.embedding <=> $2::vector
  LIMIT $3
`;

export const POLICY_PASSAGES_FOR_EVAL_SQL = `
  SELECT
    pp.document_id AS "documentId",
    pd.title AS "title",
    pp.line_no AS "line",
    pp.content AS "content",
    pp.embedding::text AS "embedding"
  FROM policy_passages pp
  JOIN policy_documents pd
    ON pd.org_id = pp.org_id AND pd.document_id = pp.document_id
  WHERE pp.org_id = $1
  ORDER BY pp.document_id ASC, pp.line_no ASC
`;

export const PRODUCT_SEARCH_SQL = `
  SELECT
    product_id AS "productId",
    name,
    description,
    1 - (description_embedding <=> $2::vector) AS "similarity"
  FROM products
  WHERE org_id = $1 AND description_embedding IS NOT NULL
  ORDER BY description_embedding <=> $2::vector
  LIMIT $3
`;

export const PRODUCTS_WITH_DESCRIPTION_SQL = `
  SELECT product_id, description
  FROM products
  WHERE org_id = $1 AND description <> ''
  ORDER BY product_id ASC
`;

export const PRODUCT_EMBEDDING_UPDATE_SQL = `
  UPDATE products
  SET description_embedding = $3::vector
  WHERE org_id = $1 AND product_id = $2
`;
