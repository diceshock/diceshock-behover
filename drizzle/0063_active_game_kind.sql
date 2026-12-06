-- 0063: player-organized groups carry a game kind (board | mahjong) and a format.
-- Existing rows are store/board-game activities, so they default to board.
ALTER TABLE actives ADD COLUMN game_kind TEXT NOT NULL DEFAULT 'board';
ALTER TABLE actives ADD COLUMN format TEXT;
