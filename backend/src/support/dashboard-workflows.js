// User-facing facts derived from the dashboard implementation. The source
// references in comments are for maintainers and are excluded from the prompt.
export const dashboardWorkflows = [
  {
    // shell-nav.js, admin-user.templates.js, admin-invitation-lookup.js
    id: "WORKFLOW-01",
    title: "Invite a Compliance dashboard user",
    text: "A Compliance supervisor opens System → User management → Add new admin user. Enter the person's work email first and review any directory details that fill in. Complete the first name, last name, phone and department as applicable, choose Compliance manager or Compliance supervisor, and select Send invitation. If an account already exists for the email, manage it from the user list. The local test directory does not send email.",
  },
  {
    // admin-user.templates.js, site/access.templates.js, provider/provider.templates.js
    id: "WORKFLOW-02",
    title: "Choose the right account or enrollment workflow",
    text: "A dashboard administrator invitation grants access to the Compliance dashboard. For someone who needs to use the Good Neighbor field app at a Site, use the Site access workflow. For a Provider Manager, a Compliance manager or supervisor can use Provider managers or the Provider record to manage enrollment. Ask whether the person needs dashboard access or field-app access if the request does not say which.",
  },
  {
    // admin-user.templates.js, admin-user.actions.js
    id: "WORKFLOW-03",
    title: "Manage an existing dashboard user",
    text: "A Compliance supervisor opens System → User management. Use the status filter to locate an Active, Invited, or Suspended account. Use the controls on that account's row to change its role, re-invite a user with a pending invitation, suspend access, or reinstate access as available for its status.",
  },
  {
    // shell-nav.js, insights-routes.js, raw-query.js
    id: "WORKFLOW-04",
    title: "Find records behind an Insights count",
    text: "Under Analyze, open Raw data and choose Issues, Checks, Complaints, or Proactive care. Set the same reporting period and Site scope as the number you are investigating. For response deadlines, choose Issues and use the Response state filter. For completed perimeter checks, choose Checks and filter by Recorded state. Open an available row to see its details.",
  },
  {
    // shell-nav.js, policy-editor.js, admin-policies.js
    id: "WORKFLOW-05",
    title: "Edit, validate, publish, or restore a Good Neighbor rubric",
    text: [
      "A Compliance supervisor opens System → Categories and rules when the editor is enabled. Live is read-only and shows the version in use. Open Draft and select Start new draft if there is no saved draft. There is one shared draft for all supervisors, and edits autosave after a short pause. In Edit, use Compare with live to see what changed.",
      "Restore from saved version reloads the latest saved draft and discards unsaved local changes after confirmation. Delete draft removes the shared draft for all supervisors after confirmation and returns to Live. Neither action changes the published rubric.",
      "In Edit, open a category's rules and use Test a scenario to see which action or follow-up question the rubric produces for a chosen severity, observation time, and answers. After making an edit, select Check translations. Review the changed text and any suggested translations by category or rule. Choose Confirm translations, or Proceed to validation stage if there are no translation changes to review.",
      "Validate draft shows the results. If validation flags a category or rule, open it from the results where an edit link is available, correct the issue, and review and validate again. After validation passes, select Get ready to publish, enter the reason for the change, and select Publish to app.",
      "Publishing immediately applies the updated rubric to new checks. Existing checks keep the rubric version they started with. To restore a previous version, open Releases, choose View release to inspect it, then select Make this version live and confirm. New checks use the restored version immediately.",
    ].join(" "),
  },
];
