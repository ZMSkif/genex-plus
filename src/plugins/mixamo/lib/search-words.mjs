// What a search word may be called in Mixamo's English names. A Russian word is met by its
// beginning, whatever its ending, and an English one also by the words Mixamo uses for the same.
const SAME = {
  hit: ["hit", "impact", "react"],
  die: ["death", "dying"],
  dead: ["death", "dying"],
  guard: ["block", "guard"],
  roll: ["roll", "dodge"],
  magic: ["spell", "magic", "cast"],
};

/** Beginnings of Russian words, the longer before the shorter they begin with. */
const RUSSIAN = [
  ["двуручн", ["great sword", "two hand"]],
  ["меч", ["sword"]],
  ["щит", ["shield"]],
  ["топор", ["axe"]],
  ["копь", ["spear"]],
  ["лук", ["bow", "archer"]],
  ["стрел", ["shoot", "fire", "firing", "arrow", "shot"]],
  ["винтовк", ["rifle"]],
  ["пистолет", ["pistol"]],
  ["маги", ["spell", "magic", "cast"]],
  ["закл", ["spell", "cast"]],
  ["комбо", ["combo"]],
  ["сери", ["combo"]],
  ["атак", ["attack", "slash"]],
  ["удар", ["attack", "slash", "punch", "kick", "melee"]],
  ["руб", ["slash"]],
  ["кулак", ["punch"]],
  ["пин", ["kick"]],
  ["ног", ["kick", "foot"]],
  ["блок", ["block"]],
  ["защит", ["block", "guard"]],
  ["уклон", ["dodge", "dodging", "evade"]],
  ["перекат", ["roll"]],
  ["получ", ["impact", "hit", "react"]],
  ["урон", ["impact", "hit", "react"]],
  ["смерт", ["death", "dying"]],
  ["умир", ["death", "dying"]],
  ["пада", ["fall"]],
  ["стойк", ["idle"]],
  ["ожидан", ["idle"]],
  ["стоит", ["idle"]],
  ["покой", ["idle"]],
  ["ход", ["walk"]],
  ["шаг", ["walk", "step"]],
  ["бег", ["run"]],
  ["бок", ["strafe"]],
  ["назад", ["back"]],
  ["впер", ["forward"]],
  ["влев", ["left"]],
  ["впра", ["right"]],
  ["поворот", ["turn"]],
  ["прыж", ["jump"]],
  ["присед", ["crouch"]],
  ["присяд", ["crouch"]],
  ["ползти", ["crawl", "prone"]],
  ["лаз", ["climb"]],
  ["сид", ["sitting", "sit"]],
  ["танц", ["danc"]],
  ["побед", ["victory", "cheer"]],
  ["крич", ["yell", "shout", "battlecry"]],
  ["усилен", ["power up"]],
  ["плав", ["swim"]],
];

/** Each word of a query with everything it may be called. */
export function wordChoices(query) {
  const words = query.split(/[\s,]+/).filter((word) => word.length > 1);
  return words.map((word) => {
    if (Object.hasOwn(SAME, word)) return SAME[word];
    return RUSSIAN.find(([start]) => word.startsWith(start))?.[1] ?? [word];
  });
}
