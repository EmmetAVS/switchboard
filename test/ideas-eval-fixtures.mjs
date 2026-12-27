// Fictional evaluation data. Query labels are curated independently of archive scoring.
export const asOf = Date.UTC(2026, 6, 1);
const day = 86_400_000;
export const ago = (days) => asOf - days * day;

export const histories = [
  {
    key: "vernacular", days: [89, 34, 5], status: "active",
    title: "Vernacular seed exchange",
    summary: "Catalog neighborhood seed swaps and store planting notes in local dialects.",
    paraphrase: "Growers trade kernels using regional vocabulary.",
  },
  {
    key: "tides", days: [143, 46, 7], status: "active",
    title: "Tidal wheelchair crossings",
    summary: "Map step-free coastal routes and crossing windows as the tide changes.",
    paraphrase: "Seaside rollator routes at low water.",
  },
  {
    key: "kiln", days: [16], status: "active",
    title: "Ceramic kiln waste heat",
    summary: "Measure whether pottery firing exhaust can preheat a community studio.",
    paraphrase: "Reclaim furnace exhaust to warm a potter's workshop.",
  },
  {
    key: "rivers", days: [150, 63, 8],
    title: "Floodplain acoustic survey",
    summary: "Use low-cost microphones to detect seasonal frog calls after river restoration.",
    paraphrase: "Listen for amphibian choruses in rehabilitated wetlands.",
  },
  {
    key: "lenses", days: [187, 84, 12],
    title: "Polarized fracture mapping",
    summary: "Record stress lines in transparent artifacts before museum conservation.",
    paraphrase: "Survey strain patterns in clear exhibits with crossed lenses.",
  },
  {
    key: "cart", days: [174, 95, 15],
    title: "Handcart alignment jig",
    summary: "A workshop guide for setting wheel toe before delivering cargo on foot.",
    paraphrase: "A fixture to straighten the wheels of a push trolley.",
  },
  {
    key: "ferry", days: [365, 340, 300], status: "abandoned",
    title: "Ferry cabin microgreen trays",
    summary: "Grow leafy seedlings aboard an out-of-service passenger ferry.",
    paraphrase: "Cultivate edible sprouts on a moored boat.",
  },
  {
    key: "cliffs", days: [400, 350], status: "rejected",
    title: "Chalk cliff projection tours",
    summary: "Project optical silhouettes over shoreline chalk escarpments during tours.",
    paraphrase: "Nighttime shadow shows on coastal bluffs.",
  },
  {
    key: "glass", days: [420],
    title: "Culvert glass harmonics",
    summary: "Listen for musical vibrations in discarded bottles during storm runoff.",
    paraphrase: "Bottle resonance in drainage tunnels.",
  },
  {
    key: "dyes", days: [18, 12, 1], attribution: "assistant",
    title: "Lichen indigo swatch library",
    summary: "Build an indexed collection of natural dye fabrics for school workshops.",
  },
  {
    key: "hollows", days: [500, 440, 365, 270],
    title: "Hollow log humidity tracker",
    summary: "Compare moisture retention in decaying wood habitats.",
  },
  {
    key: "heat", days: [240], status: "deferred",
    title: "Meteorite stereoscopy station",
    summary: "Read fractures inside meteorite wafers with a bench optical scanner.",
    constraint: "Scanner lamps require unavailable stabilized narrowband illumination.",
    revisit: "Affordable narrowband illumination modules become available.",
  },
  {
    key: "seed", days: [6],
    title: "Dialect labels for a seed bank",
    summary: "Translate packet labels for a controlled public seed vault without exchanging samples.",
  },
  {
    key: "tide", days: [3],
    title: "Tidal erosion pedestrian signs",
    summary: "Improve signs where storms repeatedly damage coastal boardwalks.",
  },
  {
    key: "stamp", days: [1], attribution: "endorsed",
    title: "Archival stamp storage survey",
    summary: "An assistant's proposal to compare sleeves for historical postal stamps that the owner explicitly endorsed.",
  },
];

export const contextual = [
  { intent: "recommend", query: "vernacular seed exchange", expected: ["vernacular"] },
  { intent: "recommend", query: "tidal wheelchair crossings", expected: ["tides"] },
  { intent: "recommend", query: "ceramic kiln waste heat", expected: ["kiln"] },
  { intent: "recurring", query: "floodplain acoustic survey", expected: ["rivers"] },
  { intent: "recurring", query: "polarized fracture mapping", expected: ["lenses"] },
  { intent: "recurring", query: "handcart alignment jig", expected: ["cart"] },
  { intent: "recommend", query: "ferry cabin microgreen trays", expected: [], excludes: "abandoned" },
  { intent: "recommend", query: "chalk cliff projection tours", expected: [], excludes: "rejected" },
  { intent: "recommend", query: "lichen indigo swatch library", expected: [], excludes: "assistant only" },
  { intent: "recommend", query: "hollow log humidity tracker", expected: [], excludes: "stale" },
  { intent: "recommend", query: "email my manager an availability note", expected: [] },
  { intent: "recommend", query: "seed funding for payroll software", expected: [] },
];

export const historical = [
  { query: "ferry cabin microgreen trays", expected: ["ferry"] },
  { query: "chalk cliff projection tours", expected: ["cliffs"] },
  { query: "culvert glass harmonics", expected: ["glass"] },
  { query: "lichen indigo swatch library", expected: ["dyes"] },
  { query: "meteorite stereoscopy station", expected: ["heat"] },
  { query: "dialect labels for a seed bank", expected: ["seed"] },
];

export const reworded = [
  { query: "growers trade kernels", expected: ["vernacular"] },
  { query: "reclaim furnace exhaust", expected: ["kiln"] },
  { query: "listen for amphibian choruses", expected: ["rivers"] },
  { query: "strain patterns in clear exhibits", expected: ["lenses"] },
  { query: "straighten the wheels of a push trolley", expected: ["cart"] },
  { query: "bottle resonance in drainage tunnels", expected: ["glass"] },
];

export function distractor(index) {
  const topics = [
    ["allotment watering", "Compare soil moisture under raised planting rows."],
    ["film scanning", "Calibrate a copy stand for color negatives."],
    ["tea brewing", "Record cooling curves for an insulated teapot."],
    ["window shades", "Measure afternoon glare in a reading room."],
    ["bike panniers", "Compare rain covers in a short winter commute."],
    ["paper folding", "Draft crease guides for a museum craft session."],
    ["sock repair", "Try different darning yarns on wool."],
    ["solar lanterns", "Check overnight room illumination after cloudy days."],
    ["library sorting", "Label an overflow shelf for returned magazines."],
    ["lunch menus", "Collect recipe substitutions for group meals."],
  ];
  const [topic, summary] = topics[index % topics.length];
  return {
    title: `${topic} notebook ${String(index).padStart(4, "0")}`, summary,
    source: "scale-fixture", event: String(index), episode: String(index),
    attribution: "user", at: ago(4 + ((index * 37) % 715)),
  };
}
