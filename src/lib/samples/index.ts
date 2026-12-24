import { CLINIC_BOOKINGS } from "./clinic-bookings";
import { ONLINE_SHOP } from "./online-shop";
import { TEAM_INVOICES } from "./team-invoices";
import type { Sample } from "./types";

export type { Sample, SampleFile } from "./types";

/**
 * Three small projects written for this site. Each repeats mistakes that turned up again and
 * again in public Supabase repositories; none of them is somebody's real app.
 */
export const SAMPLES: readonly Sample[] = [
  {
    id: "clinic-bookings",
    title: "Clinic bookings",
    about: "Patients book visits, doctors write down the outcome.",
    story: "The first tables were locked with care. The medical records came three weeks later, and nobody switched their protection on.",
    mistake: "A table without rules",
    files: CLINIC_BOOKINGS,
  },
  {
    id: "online-shop",
    title: "Online shop",
    about: "Customers order, reviews are public, the owner has a dashboard.",
    story: "The orders table is locked. The dashboard view on top of it is not, and customers may edit every column of their own profile, the admin flag included.",
    mistake: "A view that skips the rules",
    files: ONLINE_SHOP,
  },
  {
    id: "team-invoices",
    title: "Team invoices",
    about: "Many companies share one database, each with its own clients and invoices.",
    story: "Invoices check the company. Clients, bank accounts and API keys only check that somebody is logged in, or check nothing.",
    mistake: "Logged in is not the same as allowed",
    files: TEAM_INVOICES,
  },
];

export const sampleById = (id: string): Sample | undefined => SAMPLES.find((s) => s.id === id);
