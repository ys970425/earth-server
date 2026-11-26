# 전자칠판용 교사 읽기 함수: `war_admin_board`

교사 로그인한 기기에서만 불러요(`priv.need_admin`). 읽기만 하고 아무것도 바꾸지 않아요. 실명은 없고 닉네임만 있어요.

호출: `WarAPI.rpc('war_admin_board', { p_known })`  (p_known은 생략하거나 `{}` 이면 전부 받아요)

## 바뀐 것만 받기
`p_known` 에 지난번 응답의 `versions` 를 그대로 넣으면, 번호가 같은 부분(`map`·`units`·`cities`·`diplomacy`·`markets`)은 응답에서 빠져요.
`map` 은 처음에 전체, 그 뒤에는 **바뀐 칸만** 와요. 나머지(`versions`·`game`·`countries`)는 작아서 늘 와요.
칠판 폴링은 10초 이상을 권해요(서버 부담). 탭이 안 보이면 멈추세요(`document.hidden`).

## 돌려주는 모양
```
{
  versions: { game, map, units, cities, diplomacy, markets, ... },   // 다음 호출에 p_known 으로 그대로
  game: { turn, turn_seconds, turn_end (ISO 시각 또는 null), paused, combat_on, started },
  countries: [                                                       // 나라 번호 순, 늘 옴
    { id, name, type, coin,
      tiles,                      // 내 땅 칸 수
      cities,                     // 가진 도시 수
      capital_hp, capital_max_hp, capital_besieged,
      units: { army, navy, air, civil },   // 병과별 병력 수 (없는 병과는 키 없음)
      group_size,                 // 이번 전쟁에 가져온 모둠 인원 (4 이하면 4명 모둠 규칙)
      roles: [ { role, nick, absent } ]    // 학생이 고른 역할 (한 학생이 2역할이면 두 줄)
    } ],
  diplomacy: [ { a, b, status, no_war_until } ],        // status: peace | war | ally ... (바뀔 때만)
  units:  [ { id, country, kind, tile, hp, commander } ],   // 전체 목록 (바뀔 때만)
  cities: [ { id, tile, kind, country, name, hp, max_hp, besieged, buildings } ],   // 전체 (바뀔 때만)
  map:    [ [ tile_id, terrain, res, owner, imp, imp_ruined ], ... ],   // 처음 전체 · 그 뒤 바뀐 칸만 (war_poll 의 map 과 같은 모양)
  markets:[ { id, tile, art, name } ]                    // (바뀔 때만)
}
```
- 색은 서버에 없어요: 나라 색은 칠판 쪽에서 `type` 이나 `id` 로 정해요 (`war.css`/`war-rules.js` 참고).
- 외교 제안·첩보·지갑 같은 비공개 정보는 일부러 뺐어요. 필요하면 알려 주세요.
- 지도 그리기는 학생 화면과 같은 `window.WarHexMap` 에 `map`·`units`·`cities`를 넣으면 돼요.
- 시험: `npm run test:war:board-api` (칠판 화면 시험 `tests/war/board.test.mjs` 는 헬피 담당, 건드리지 않았어요).
