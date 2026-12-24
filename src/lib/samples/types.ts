export interface SampleFile {
  path: string;
  sql: string;
}

export interface Sample {
  id: string;
  title: string;
  /** What the app does. */
  about: string;
  /** What went wrong, in the developer's own situation. */
  story: string;
  /** The mistake behind the worst hole, as a short label. */
  mistake: string;
  files: SampleFile[];
}
