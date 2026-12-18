/**
 * The last step of every job, whichever engine translated it: mark it delivered, start the
 * Confidence Score where there is one, send the files email, and tell the CRM.
 */
const store = require("../store");
const leads = require("./leads");
const tone = require("./tone");
const crm = require("./crm");
const confidence = require("./confidence");

async function complete(jobId) {
  const delivered = await store.updateJob(jobId, { status: "delivered" });
  await store.appendJobEvent(jobId, "delivered");
  // The Confidence Score runs now; an email left while it was translating waits for it.
  if (!(await confidence.start(delivered, leads.sendFilesIfRequested))) await leads.sendFilesIfRequested(delivered);
  await tone.release(jobId); // a wxrks job's projects are done with the tone's agent
  await crm.recordTranslation(delivered);
  return delivered;
}

module.exports = { complete };
