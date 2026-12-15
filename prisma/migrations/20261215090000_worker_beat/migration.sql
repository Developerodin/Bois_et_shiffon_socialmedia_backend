-- WorkerBeat: one row per worker process, stamped once a minute, so the admin console can tell the worker is alive. Additive only.

-- CreateTable
CREATE TABLE "WorkerBeat" (
    "instance" TEXT NOT NULL,
    "lastBeatAt" TIMESTAMP(3) NOT NULL,
    "loops" INTEGER NOT NULL,

    CONSTRAINT "WorkerBeat_pkey" PRIMARY KEY ("instance")
);
