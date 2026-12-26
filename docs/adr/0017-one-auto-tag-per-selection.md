# One auto-tag selection is one Activity entry

A selection has one auto-tag batch, even when dispatch takes many sends (FAC-651). Its jobs and any explicitly requested prerequisite extractions are reserved together in D1, so a quota refusal leaves neither behind and recovery can finish a partial dispatch.

The prerequisite is an extraction batch for scheduling, identified by its parent action. Each waiting auto-tag records the exact prerequisite job, which concurrent selections can share. It participates in deciding which extraction is newest (ADR 0009), but only the auto-tag asks for attention and shows the extraction cause when content is missing. An independently requested extraction keeps its own entry. Old batches have no recorded relationship, so their times cannot tell us which actions belonged together.
