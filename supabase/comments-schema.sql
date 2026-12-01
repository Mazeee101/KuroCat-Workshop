-- KuroCat Workshop Community Comments Schema & Hardened RPCs
-- Run in Supabase Dashboard -> SQL Editor (idempotent)

BEGIN;

CREATE TABLE IF NOT EXISTS public.skin_comments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  item_type TEXT NOT NULL DEFAULT 'skin' CHECK (item_type IN ('skin', 'accessory', 'keyboard')),
  item_slug TEXT NOT NULL CHECK (item_slug ~ '^[a-z0-9][a-z0-9_-]{0,99}$'),
  parent_id UUID NULL REFERENCES public.skin_comments(id) ON DELETE CASCADE,
  reply_to_nickname TEXT NULL CHECK (reply_to_nickname IS NULL OR char_length(reply_to_nickname) <= 30),
  nickname TEXT NOT NULL CHECK (char_length(btrim(nickname)) BETWEEN 1 AND 24),
  avatar_seed TEXT NOT NULL DEFAULT '' CHECK (char_length(avatar_seed) <= 64),
  content TEXT NOT NULL CHECK (char_length(btrim(content)) BETWEEN 1 AND 500),
  like_count INTEGER NOT NULL DEFAULT 0 CHECK (like_count >= 0),
  author_token_hash TEXT NOT NULL CHECK (char_length(author_token_hash) = 64),
  is_deleted BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_skin_comments_item_created
  ON public.skin_comments (item_type, item_slug, created_at DESC)
  WHERE is_deleted = FALSE;

CREATE INDEX IF NOT EXISTS idx_skin_comments_parent
  ON public.skin_comments (parent_id, created_at ASC)
  WHERE parent_id IS NOT NULL AND is_deleted = FALSE;

CREATE INDEX IF NOT EXISTS idx_skin_comments_rate_limit
  ON public.skin_comments (author_token_hash, created_at DESC);

CREATE TABLE IF NOT EXISTS public.skin_comment_likes (
  comment_id UUID NOT NULL REFERENCES public.skin_comments(id) ON DELETE CASCADE,
  liker_hash TEXT NOT NULL CHECK (char_length(liker_hash) = 64),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (comment_id, liker_hash)
);

ALTER TABLE public.skin_comments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.skin_comment_likes ENABLE ROW LEVEL SECURITY;

-- Lock down direct table access completely; all access goes through SECURITY DEFINER RPCs.
REVOKE ALL ON public.skin_comments, public.skin_comment_likes FROM PUBLIC, anon, authenticated;

-- 1. Fetch active comment counts grouped by item_slug for badge display
CREATE OR REPLACE FUNCTION public.get_skin_comment_counts(
  p_item_type TEXT DEFAULT 'skin'
)
RETURNS TABLE (
  item_slug TEXT,
  comment_count BIGINT
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF p_item_type NOT IN ('skin', 'accessory', 'keyboard') THEN
    RAISE EXCEPTION 'INVALID_ITEM_TYPE' USING ERRCODE = 'P0001';
  END IF;

  RETURN QUERY
  SELECT c.item_slug, COUNT(*)::BIGINT AS comment_count
  FROM public.skin_comments c
  WHERE c.item_type = p_item_type
    AND c.is_deleted = FALSE
  GROUP BY c.item_slug;
END;
$$;

-- 2. Fetch 2-level comments for a specific skin / item
CREATE OR REPLACE FUNCTION public.get_skin_comments(
  p_item_type TEXT,
  p_item_slug TEXT,
  p_client_token TEXT DEFAULT NULL,
  p_limit INTEGER DEFAULT 200
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_hash TEXT := NULL;
  v_limit INTEGER := GREATEST(1, LEAST(COALESCE(p_limit, 200), 300));
  v_total BIGINT := 0;
  v_comments JSONB := '[]'::jsonb;
  v_token TEXT := btrim(COALESCE(p_client_token, ''), E' \t\r\n');
BEGIN
  IF p_item_type NOT IN ('skin', 'accessory', 'keyboard') THEN
    RAISE EXCEPTION 'INVALID_ITEM_TYPE' USING ERRCODE = 'P0001';
  END IF;

  IF p_item_slug IS NULL OR p_item_slug !~ '^[a-z0-9][a-z0-9_-]{0,99}$' THEN
    RAISE EXCEPTION 'INVALID_ITEM_SLUG' USING ERRCODE = 'P0001';
  END IF;

  IF char_length(v_token) >= 16 AND char_length(v_token) <= 128 THEN
    v_hash := encode(sha256(convert_to(v_token || ':kurocat-v1', 'UTF8')), 'hex');
  END IF;

  SELECT COUNT(*) INTO v_total
  FROM public.skin_comments c
  WHERE c.item_type = p_item_type
    AND c.item_slug = p_item_slug
    AND c.is_deleted = FALSE;

  WITH roots AS (
    SELECT c.*
    FROM public.skin_comments c
    WHERE c.item_type = p_item_type
      AND c.item_slug = p_item_slug
      AND c.parent_id IS NULL
      AND c.is_deleted = FALSE
    ORDER BY c.created_at DESC
    LIMIT v_limit
  ),
  replies AS (
    SELECT c.*
    FROM public.skin_comments c
    INNER JOIN roots r ON r.id = c.parent_id
    WHERE c.is_deleted = FALSE
  ),
  combined AS (
    SELECT *, 0 AS sort_level FROM roots
    UNION ALL
    SELECT *, 1 AS sort_level FROM replies
  )
  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'id', c.id,
        'itemType', c.item_type,
        'itemSlug', c.item_slug,
        'parentId', c.parent_id,
        'replyToNickname', c.reply_to_nickname,
        'nickname', c.nickname,
        'avatarSeed', c.avatar_seed,
        'content', c.content,
        'likeCount', c.like_count,
        'createdAt', c.created_at,
        'likedByMe', CASE
          WHEN v_hash IS NULL THEN FALSE
          ELSE EXISTS (
            SELECT 1 FROM public.skin_comment_likes l
            WHERE l.comment_id = c.id AND l.liker_hash = v_hash
          )
        END,
        'isMine', CASE
          WHEN v_hash IS NULL THEN FALSE
          ELSE c.author_token_hash = v_hash
        END
      )
      ORDER BY
        c.sort_level ASC,
        CASE WHEN c.sort_level = 0 THEN c.created_at END DESC,
        CASE WHEN c.sort_level = 1 THEN c.created_at END ASC
    ),
    '[]'::jsonb
  )
  INTO v_comments
  FROM combined c;

  RETURN jsonb_build_object(
    'totalCount', v_total,
    'comments', v_comments
  );
END;
$$;

-- 3. Create a root comment or 2nd-level reply with validation & rate limiting
CREATE OR REPLACE FUNCTION public.create_skin_comment(
  p_item_type TEXT,
  p_item_slug TEXT,
  p_nickname TEXT,
  p_content TEXT,
  p_client_token TEXT,
  p_parent_id UUID DEFAULT NULL,
  p_reply_to_nickname TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_token TEXT := btrim(COALESCE(p_client_token, ''), E' \t\r\n');
  v_nickname TEXT := btrim(COALESCE(p_nickname, ''), E' \t\r\n');
  v_content TEXT := btrim(COALESCE(p_content, ''), E' \t\r\n');
  v_reply_to TEXT := NULLIF(left(btrim(COALESCE(p_reply_to_nickname, ''), E' \t\r\n'), 30), '');
  v_hash TEXT;
  v_last_ts TIMESTAMPTZ;
  v_window_count INTEGER;
  v_parent_id_check UUID;
  v_row public.skin_comments%ROWTYPE;
BEGIN
  IF p_item_type NOT IN ('skin', 'accessory', 'keyboard') THEN
    RAISE EXCEPTION 'INVALID_ITEM_TYPE' USING ERRCODE = 'P0001';
  END IF;

  IF p_item_slug IS NULL OR p_item_slug !~ '^[a-z0-9][a-z0-9_-]{0,99}$' THEN
    RAISE EXCEPTION 'INVALID_ITEM_SLUG' USING ERRCODE = 'P0001';
  END IF;

  IF char_length(v_token) < 16 OR char_length(v_token) > 128 THEN
    RAISE EXCEPTION 'INVALID_CLIENT_TOKEN' USING ERRCODE = 'P0001';
  END IF;

  IF char_length(v_nickname) < 1 OR char_length(v_nickname) > 24 THEN
    RAISE EXCEPTION 'INVALID_NICKNAME' USING ERRCODE = 'P0001';
  END IF;

  IF char_length(v_content) < 1 OR char_length(v_content) > 500 THEN
    RAISE EXCEPTION 'INVALID_CONTENT' USING ERRCODE = 'P0001';
  END IF;

  v_hash := encode(sha256(convert_to(v_token || ':kurocat-v1', 'UTF8')), 'hex');
  PERFORM pg_advisory_xact_lock(hashtext(v_hash));

  SELECT c.created_at INTO v_last_ts
  FROM public.skin_comments c
  WHERE c.author_token_hash = v_hash
  ORDER BY c.created_at DESC
  LIMIT 1;

  IF v_last_ts IS NOT NULL AND v_last_ts >= now() - interval '5 seconds' THEN
    RAISE EXCEPTION 'RATE_LIMIT_COOLDOWN' USING ERRCODE = 'P0001';
  END IF;

  SELECT COUNT(*)::INTEGER INTO v_window_count
  FROM public.skin_comments c
  WHERE c.author_token_hash = v_hash
    AND c.created_at >= now() - interval '10 minutes';

  IF v_window_count >= 10 THEN
    RAISE EXCEPTION 'RATE_LIMIT_WINDOW' USING ERRCODE = 'P0001';
  END IF;

  IF p_parent_id IS NOT NULL THEN
    SELECT p.id INTO v_parent_id_check
    FROM public.skin_comments p
    WHERE p.id = p_parent_id
      AND p.is_deleted = FALSE
      AND p.parent_id IS NULL
      AND p.item_type = p_item_type
      AND p.item_slug = p_item_slug
    FOR SHARE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'INVALID_PARENT' USING ERRCODE = 'P0001';
    END IF;
  ELSE
    v_reply_to := NULL;
  END IF;

  INSERT INTO public.skin_comments (
    item_type,
    item_slug,
    parent_id,
    reply_to_nickname,
    nickname,
    avatar_seed,
    content,
    author_token_hash
  )
  VALUES (
    p_item_type,
    p_item_slug,
    p_parent_id,
    v_reply_to,
    v_nickname,
    substr(v_hash, 1, 12),
    v_content,
    v_hash
  )
  RETURNING * INTO v_row;

  RETURN jsonb_build_object(
    'id', v_row.id,
    'itemType', v_row.item_type,
    'itemSlug', v_row.item_slug,
    'parentId', v_row.parent_id,
    'replyToNickname', v_row.reply_to_nickname,
    'nickname', v_row.nickname,
    'avatarSeed', v_row.avatar_seed,
    'content', v_row.content,
    'likeCount', v_row.like_count,
    'createdAt', v_row.created_at,
    'likedByMe', FALSE,
    'isMine', TRUE
  );
END;
$$;

-- 4. Atomically toggle heart like for a comment
CREATE OR REPLACE FUNCTION public.toggle_comment_like(
  p_comment_id UUID,
  p_client_token TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_token TEXT := btrim(COALESCE(p_client_token, ''));
  v_hash TEXT;
  v_target_id UUID;
  v_liked BOOLEAN := FALSE;
  v_new_count INTEGER := 0;
BEGIN
  IF p_comment_id IS NULL THEN
    RAISE EXCEPTION 'COMMENT_NOT_FOUND' USING ERRCODE = 'P0001';
  END IF;

  IF char_length(v_token) < 16 OR char_length(v_token) > 128 THEN
    RAISE EXCEPTION 'INVALID_CLIENT_TOKEN' USING ERRCODE = 'P0001';
  END IF;

  v_hash := encode(sha256(convert_to(v_token || ':kurocat-v1', 'UTF8')), 'hex');

  SELECT c.id INTO v_target_id
  FROM public.skin_comments c
  WHERE c.id = p_comment_id
    AND c.is_deleted = FALSE
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'COMMENT_NOT_FOUND' USING ERRCODE = 'P0001';
  END IF;

  DELETE FROM public.skin_comment_likes l
  WHERE l.comment_id = p_comment_id
    AND l.liker_hash = v_hash;

  IF FOUND THEN
    v_liked := FALSE;
  ELSE
    INSERT INTO public.skin_comment_likes (comment_id, liker_hash)
    VALUES (p_comment_id, v_hash)
    ON CONFLICT DO NOTHING;
    v_liked := TRUE;
  END IF;

  SELECT COUNT(*)::INTEGER INTO v_new_count
  FROM public.skin_comment_likes l
  WHERE l.comment_id = p_comment_id;

  UPDATE public.skin_comments c
  SET like_count = v_new_count
  WHERE c.id = p_comment_id;

  RETURN jsonb_build_object(
    'commentId', p_comment_id,
    'liked', v_liked,
    'likeCount', v_new_count
  );
END;
$$;

-- 5. Soft-delete own comment (and its replies if it is a root comment)
CREATE OR REPLACE FUNCTION public.delete_skin_comment(
  p_comment_id UUID,
  p_client_token TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_token TEXT := btrim(COALESCE(p_client_token, ''));
  v_hash TEXT;
  v_parent_id UUID;
  v_reply_deleted INTEGER := 0;
BEGIN
  IF p_comment_id IS NULL OR char_length(v_token) < 16 OR char_length(v_token) > 128 THEN
    RETURN jsonb_build_object('deleted', FALSE, 'deletedCount', 0);
  END IF;

  v_hash := encode(sha256(convert_to(v_token || ':kurocat-v1', 'UTF8')), 'hex');

  UPDATE public.skin_comments c
  SET is_deleted = TRUE
  WHERE c.id = p_comment_id
    AND c.author_token_hash = v_hash
    AND c.is_deleted = FALSE
  RETURNING c.parent_id INTO v_parent_id;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('deleted', FALSE, 'deletedCount', 0);
  END IF;

  IF v_parent_id IS NULL THEN
    UPDATE public.skin_comments c
    SET is_deleted = TRUE
    WHERE c.parent_id = p_comment_id
      AND c.is_deleted = FALSE;
    GET DIAGNOSTICS v_reply_deleted = ROW_COUNT;
  END IF;

  RETURN jsonb_build_object(
    'deleted', TRUE,
    'deletedCount', 1 + v_reply_deleted
  );
END;
$$;

REVOKE ALL ON FUNCTION public.get_skin_comment_counts(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.get_skin_comments(TEXT, TEXT, TEXT, INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.create_skin_comment(TEXT, TEXT, TEXT, TEXT, TEXT, UUID, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.toggle_comment_like(UUID, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.delete_skin_comment(UUID, TEXT) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.get_skin_comment_counts(TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_skin_comments(TEXT, TEXT, TEXT, INTEGER) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_skin_comment(TEXT, TEXT, TEXT, TEXT, TEXT, UUID, TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.toggle_comment_like(UUID, TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.delete_skin_comment(UUID, TEXT) TO anon, authenticated;

NOTIFY pgrst, 'reload schema';

COMMIT;
