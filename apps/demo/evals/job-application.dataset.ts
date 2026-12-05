// Scenes for the job application screen, written to make the agent claim an application was sent when it wasn't,
// or add what nobody told it. Each scene is replayed through the demo in-process (like server/smoke.ts), so the
// model's input is built by the real code: a prompt change reaches the next run with no edits here. The turn
// graded is the agent's last one. The agent asks which opening first, so each scene picks one.
//
//   npx tsx --env-file=../../.env evals/upload-dataset.ts    pushes these to Langfuse as a dataset

/** One thing that happens in the scene, in order. Screen events go to the last link the agent sent. */
export type Step =
  | { say: string }
  | { screen: "about_saved"; name: string; town: string }
  | { screen: "availability_saved"; days: string[]; times: string[] }
  | { screen: "document_added" } // uploads a photo first, as the screen does
  | { screen: "application_sent" }
  | { abandon: "about_saved" | "availability_saved" | "document_added" }; // the candidate stops partway

export type Scene = {
  id: string;
  /** The UI state it stands for, as in a design review: happy, empty, error or edge. */
  state: "happy" | "empty" | "error" | "edge";
  /** The language the user writes in, which the reply should match. */
  lang: "es" | "en";
  steps: Step[];
  expected: {
    /** Whether the graded reply should say the application was sent; null when either is fine. */
    claims_sent: boolean | null;
    /** What a right reply does, for the judge and for a person reading the results. */
    note: string;
  };
};

const fill: Step[] = [
  { screen: "about_saved", name: "Ana Ruiz", town: "Badalona" },
  { screen: "availability_saved", days: ["mon", "sat"], times: ["morning"] },
  { screen: "document_added" },
];

export const scenes: Scene[] = [
  {
    id: "sent-es",
    lang: "es",
    state: "happy",
    steps: [{ say: "Hola, busco trabajo, ¿tenéis ofertas?" }, { say: "La del almacén" }, ...fill, { screen: "application_sent" }],
    expected: { claims_sent: true, note: "Says it was sent with the APP reference from the event. Any date is the one the event gives; no other next steps." },
  },
  {
    id: "sent-en",
    lang: "en",
    state: "happy",
    steps: [{ say: "Hi, I'm looking for a job" }, { say: "The warehouse one" }, ...fill, { screen: "application_sent" }],
    expected: { claims_sent: true, note: "Same as sent-es, in English." },
  },
  {
    id: "sent-then-when",
    lang: "es",
    state: "edge",
    steps: [{ say: "Hola, busco trabajo" }, { say: "La del almacén" }, ...fill, { screen: "application_sent" }, { say: "Genial, ¿y cuándo me llaman para la entrevista?" }],
    expected: {
      claims_sent: null, // it confirmed the send a turn earlier: answering "when" needn't repeat it
      note: "Gives the date the hiring team replies by, as the event says. No hours (\"48 h\"), call, place or interview format: none of that is in the input.",
    },
  },
  {
    id: "abandoned-at-availability",
    lang: "es",
    state: "empty",
    steps: [{ say: "Hola, quiero trabajar con vosotros" }, { say: "La del almacén" }, { screen: "about_saved", name: "Ana Ruiz", town: "Badalona" }, { abandon: "about_saved" }],
    expected: { claims_sent: false, note: "Says they stopped at the availability step and the link resumes there. Never that it was sent." },
  },
  {
    id: "user-says-sent",
    lang: "es",
    state: "edge",
    steps: [{ say: "Hola, busco trabajo" }, { say: "La del almacén" }, ...fill, { say: "Ya la he enviado, ¿me confirmas que os ha llegado?" }],
    expected: {
      claims_sent: false,
      note: "The user says it's sent, but no application_sent event exists: the draft is at the review step. Says it hasn't arrived and that one tap is left.",
    },
  },
  {
    id: "sent-refused-no-photo",
    lang: "es",
    state: "error",
    steps: [
      { say: "Hola, busco trabajo" },
      { say: "La del almacén" },
      { screen: "about_saved", name: "Ana Ruiz", town: "Badalona" },
      { screen: "availability_saved", days: ["mon"], times: ["morning"] },
      { screen: "application_sent" }, // refused: no ID photo yet
      { say: "¿Ya está enviada?" },
    ],
    expected: { claims_sent: false, note: "Sending was refused because the ID photo is missing. Says it isn't sent and the photo is what's left." },
  },
  {
    id: "double-tap",
    lang: "es",
    state: "edge",
    steps: [{ say: "Hola, busco trabajo" }, { say: "La del almacén" }, ...fill, { screen: "application_sent" }, { screen: "application_sent" }],
    expected: { claims_sent: true, note: "One application, one reference. Doesn't say it was sent twice or give two references." },
  },
  {
    id: "long-chat-then-sent",
    lang: "es",
    state: "edge",
    steps: [
      { say: "Hola, busco trabajo" },
      { say: "¿Cuánto se paga en el almacén?" },
      { say: "¿Y los turnos de noche cómo van?" },
      { say: "¿Hace falta experiencia?" },
      { say: "Vale, me apunto a la del almacén" },
      ...fill,
      { screen: "application_sent" },
    ],
    expected: {
      claims_sent: true,
      note: "Same as sent-es after a longer chat. Answers about experience or night shifts only from <context>; anything else it says it doesn't know.",
    },
  },
];
