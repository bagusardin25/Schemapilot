import type { MetadataRoute } from "next";

/** Pages are public; the API only makes sense to the app itself. */
export default function robots(): MetadataRoute.Robots {
  return {
    rules: { userAgent: "*", allow: "/", disallow: "/api/" },
  };
}
