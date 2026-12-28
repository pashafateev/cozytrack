import { PrismaClient } from "@prisma/client";

// Bookkeeping for publishing a track's audio. Track rows are returned to
// browsers and ingest as they are, so these are read only when selected.
const createClient = () =>
  new PrismaClient({
    omit: {
      track: { audioRevision: true, publishedRevision: true, oldKeyReused: true },
    },
  });

const globalForPrisma = globalThis as unknown as {
  prisma: ReturnType<typeof createClient>;
};

export const db = globalForPrisma.prisma || createClient();

if (process.env.NODE_ENV !== "production") globalForPrisma.prisma = db;
