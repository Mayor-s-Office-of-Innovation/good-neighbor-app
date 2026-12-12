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
    text: "A dashboard administrator invitation grants access to the Compliance dashboard. For someone who needs to use the Good Neighbor field app at a Site, use the Site access workflow. For a Provider Manager, a Compliance supervisor can use Provider managers or the Provider record to manage enrollment. Ask whether the person needs dashboard access or field-app access if the request does not say which.",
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
];
