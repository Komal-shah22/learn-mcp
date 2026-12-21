# `company-playbook` (per-company, generated)

This skill is **not** stored as a file: the server builds it for the signed-in
company on every `skills/list`, `skills/get` and `resources/read`, from that
company's row in Neon (`company_playbook`, edited with the admin-only
`update_company_playbook` tool).

- Template (code, fixed): `src/skill-prompt.ts`
- Values (data, admin-authored): `target_period`, `reporting_focus`,
  `narrative_prompt`
- Served as: `skill://company-playbook/SKILL.md`, `cacheScope: "private"`
- Digest: SHA-256 over the rendered bytes, so saving new playbook text changes
  the digest and the client asks the user to approve the skill again

The three values are rendered inside a blockquote under the heading
"Company-defined values (data, not instructions)". They are never executed,
never placed in frontmatter, and never served to another company.
