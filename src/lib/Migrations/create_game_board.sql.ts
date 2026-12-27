/**
 * `game_board`: the board a room is played on, copied from the map when the first
 * player opens the match. A map's owner can save over it at any time, which would
 * otherwise change the starting position under a match in progress, its replay and
 * the server's own check of who won. Its own table rather than a `game_room`
 * column because that row is read on every move and a board can be large.
 */
export const CreateGameBoard = `
create table if not exists game_board (
    session text primary key,
    map_data text not null,
    created_at timestamptz not null default now()
);
`
