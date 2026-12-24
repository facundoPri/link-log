// The sample library shown on the page. Invented pages use .example hosts; the few real pages
// (Ink & Switch, Chrome docs) are summarized, never quoted. The video and the post are invented too.

/** Tag name → hue of the app's tag palette (.t0 to .t7). */
const TONES: Record<string, number> = {
  research: 5,
  "to read": 2,
  recipes: 1,
  "quick dinner": 7,
  "side project": 3,
  design: 6,
};
export const tone = (name: string) => TONES[name] ?? 4;

/** What the visitor would have written for each tag, and how many links carry it. */
export const RULES = [
  { name: "research", rule: "Papers and explainers I could cite in the thesis.", threshold: 80, count: 24 },
  { name: "recipes", rule: "Pages with a recipe I can cook at home.", threshold: 80, count: 18 },
  { name: "quick dinner", rule: "Dinner on a weeknight, under 30 minutes.", threshold: 85, count: 7 },
  { name: "side project", rule: "Docs and threads for the extension I am building.", threshold: 80, count: 13 },
  { name: "design", rule: "Interface ideas worth showing the club.", threshold: 80, count: 9 },
  { name: "to read", rule: "Long reads for a quiet hour. No reference docs.", threshold: 75, count: 42 },
];

export type Sample = {
  id: string;
  title: string;
  description: string;
  domain: string;
  saved: string;
  /** Drawn thumbnail in LibraryWindow. */
  art: "essay" | "dish" | "video" | "docs" | "photo";
  /** What Linklog read to get the text. */
  source: string;
  text: string[];
  /** Score per tag, in %. The tag is applied when it reaches its threshold. */
  scores: Record<string, number>;
  lenses: { read: { answer: "Yes" | "No"; score: number }; project: { answer: string; score: number } };
};

export const LENSES = { read: "Read this week?", project: "Which project?" };

export const SAMPLES: Sample[] = [
  {
    id: "local-first",
    title: "Local-first software",
    description: "Seven ideals for apps that keep your data on your own devices.",
    domain: "inkandswitch.com",
    saved: "2h",
    art: "essay",
    source: "Read from the page",
    text: [
      "The essay asks for apps that feel as shared as a web app while the main copy of your work stays on your device.",
      "It lists seven ideals, among them working offline, no waiting on a server and files that outlive the company.",
    ],
    scores: { research: 93, "to read": 86, "side project": 41, design: 38, recipes: 1, "quick dinner": 1 },
    lenses: { read: { answer: "Yes", score: 91 }, project: { answer: "Thesis", score: 84 } },
  },
  {
    id: "orzo",
    title: "One pan lemon orzo with spinach",
    description: "Twenty five minutes, one pan, no draining.",
    domain: "tidekitchen.example",
    saved: "5h",
    art: "dish",
    source: "Read from the page",
    text: [
      "Toast the orzo in butter, add stock in two pours and stir until it turns creamy.",
      "Off the heat, fold in spinach, lemon zest and feta. Serves two, with leftovers for lunch.",
    ],
    scores: { recipes: 97, "quick dinner": 88, "to read": 12, design: 3, research: 2, "side project": 1 },
    lenses: { read: { answer: "No", score: 11 }, project: { answer: "Other", score: 78 } },
  },
  {
    id: "diffusion",
    title: "How diffusion models learn to denoise",
    description: "A 19 minute walk through noise schedules, drawn by hand.",
    domain: "youtube.com",
    saved: "1d",
    art: "video",
    source: "Read from the captions",
    text: [
      "We start with a clean photo and add a little noise, a thousand times, until nothing is left of it.",
      "The network only ever learns one small step back. Run it a thousand times and a picture appears.",
    ],
    scores: { research: 91, "to read": 68, design: 22, "side project": 9, recipes: 1, "quick dinner": 1 },
    lenses: { read: { answer: "Yes", score: 87 }, project: { answer: "Thesis", score: 92 } },
  },
  {
    id: "tab-groups",
    title: "chrome.tabGroups API reference",
    description: "Read, move and color tab groups from an extension.",
    domain: "developer.chrome.com",
    saved: "2d",
    art: "docs",
    source: "Read from the page",
    text: [
      "Extensions can rename, recolor, collapse and move the groups in the tab strip.",
      "Adding a tab to a group, or taking it out, goes through chrome.tabs instead.",
    ],
    scores: { "side project": 95, "to read": 31, research: 18, design: 7, recipes: 1, "quick dinner": 1 },
    lenses: { read: { answer: "No", score: 24 }, project: { answer: "Extension", score: 96 } },
  },
  {
    id: "reading-list",
    title: "Post by Mara Quill",
    description: "The reading list for our interface club, as a photo.",
    domain: "x.com",
    saved: "3d",
    art: "photo",
    source: "Read from the post and the text in its image",
    text: [
      "The reading list for our interface club. Bring one screenshot you argue with.",
      "In the image: week 1, dense tables. Week 2, empty states. Week 3, undo.",
    ],
    scores: { design: 94, "to read": 83, research: 52, "side project": 14, recipes: 1, "quick dinner": 1 },
    lenses: { read: { answer: "Yes", score: 80 }, project: { answer: "Other", score: 61 } },
  },
];

const thresholdOf = (name: string) => RULES.find((r) => r.name === name)!.threshold;
export const scored = (s: Sample) =>
  Object.entries(s.scores).map(([name, score]) => ({ name, score, threshold: thresholdOf(name), applied: score >= thresholdOf(name) }));
export const tagsOf = (s: Sample) => scored(s).filter((t) => t.applied);
