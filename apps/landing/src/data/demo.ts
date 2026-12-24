// Synthetic pages for a single library. The landing never reads the visitor's history.
export const links = [
  {
    id: "lisbon", title: "A weekend in Lisbon by tram", site: "Slow Guides",
    description: "A two-day route through Alfama and the old town, starting at the station.",
    tags: ["weekend", "Portugal"],
    excerpt: "Take the train to Santa Apolónia on Saturday. Walk up to Alfama and ride the tram back.",
    answer: "Yes",
  },
  {
    id: "pasta", title: "Lemon pasta in 20 minutes", site: "The Table",
    description: "Save some pasta water for a silky sauce of lemon zest, butter and Parmesan.",
    tags: ["quick dinner"],
  },
  {
    id: "type", title: "How letterpress shaped modern type", site: "Type Journal",
    description: "A tour of a print shop and the small decisions that make type readable.",
    tags: ["design", "to read"],
  },
  {
    id: "coast", title: "Walking the Algarve coast", site: "Footpaths",
    description: "Clifftop trails and hidden coves along the southern coast.",
    tags: ["Portugal", "to read"],
    excerpt: "This five-day walk starts at a remote trailhead. You’ll need a car to get there and a second driver to pick you up at the end.",
    answer: "No",
  },
  {
    id: "porto", title: "Two days in Porto", site: "Slow Guides",
    description: "An overnight rail trip with time for a walk along the Douro.",
    tags: ["weekend", "Portugal"],
    excerpt: "Arrive by train on Friday evening. Leave your bags near São Bento and walk down to the river. The last train home leaves on Sunday.",
    answer: "Yes",
  },
] as const;

export const tags = [
  { name: "weekend", tone: 3 },
  { name: "Portugal", tone: 5 },
  { name: "quick dinner", tone: 1 },
  { name: "design", tone: 7 },
  { name: "to read", tone: 2 },
].map(tag => ({ ...tag, count: links.filter(link => link.tags.some(name => name === tag.name)).length }));

export const tone = (name: string) => tags.find(tag => tag.name === name)?.tone ?? 5;
export const trips = links.filter(link => "answer" in link);
