  const CONFIG = {
    ownerName: "Alex Rivera",
    ownEmail: "alex@riveralabs.example",
    about: "Alex runs partnerships at Rivera Labs and hosts a monthly AI meetup.",
    voice: "Warm, brief, a little dry. Short paragraphs.",
    rules: "US spelling. No exclamation points.",
    signoff: "Alex",
    defaultModel: "claude",
    models: [],
    notion: null,
    copyTargets: [],
    searchExample: "from:dana newer_than:7d",
    tasks: null,
    contacts: null,
    clay: false,
    calendar: false,
    workHours: [9, 17],
    waitingDays: 3,
    readOnly: false,
    voiceSource: "",
    lessons: "",
    mailRules: [],
    features: {},
    // WHOM.md records (https://github.com/AaronRoeF/whom): harness_whom.js. "WHOM" answers with the record as text and
    // passes its cap as max_chars; "People" answers with the record in a JSON string field and has a smaller cap.
    context: [
      { label: "WHOM", server: "exo-mesh", tool: "whom", input: { person: "{{email}}", max_chars: "{{maxChars}}" } },
      { label: "People", server: "People", tool: "people_record", maxChars: 1200, input: { email: "{{email}}", max_chars: "{{maxChars}}" } },
      { label: "Notes", server: "Notes", tool: "notes_search", input: { q: "{{email}}" } }
    ],
    actions: [],
    lookup: [],
    snippets: [{ name: "Meetup basics", text: "Hi {{firstName}}, the meetup is the first Thursday of each month at 6pm." }],
    labelPrefix: "CB",
    repoUrl: "https://github.com/mrhinkle/chatterbuilt-mail",
    supportUrl: "https://github.com/mrhinkle/chatterbuilt-mail/issues"
  };
