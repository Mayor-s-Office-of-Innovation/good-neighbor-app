// Dashboard procedures for use at inference time. Keep source IDs stable.
export const dashboardSources = [
  [
    "01",
    "Who uses the Compliance dashboard?",
    "City Compliance managers use the dashboard to review Sites, manage their assigned compliance work, and analyze Good Neighbor activity. Compliance supervisors also administer users, create and manage entities, and use supervisor-only tools such as System status and Policies. Field staff record activity in the Good Neighbor app.",
  ],
  [
    "02",
    "Why is a menu item, button, or Site action missing?",
    "Navigation and editing depend on your dashboard role, the Site or Program assignment, and whether the feature is available in this environment. Seeing a Site in the directory does not grant permission to change it. Ask a Compliance supervisor to check your account role and assignment.",
  ],
  [
    "03",
    "How do I update my profile or sign out?",
    "Open the account menu in the sidebar. Choose My profile to review or update your own information, or Sign out to end the session. Complete your profile before issuing compliance letters that require your contact information.",
  ],
  [
    "04",
    "How do I find a Site?",
    "Open Sites under Manage. Search or use the available filters to narrow the directory, then open the Site by name. Open Providers & Programs to start from the organization or oversight Program instead.",
  ],
  [
    "05",
    "What are Providers, Programs, and Sites?",
    "A Provider operates Sites. A Site is the location where Good Neighbor work is recorded. Programs represent City-side oversight relationships. A Site can have more than one Program relationship, with one designated lead where applicable. Review the Site record before changing an assignment.",
  ],
  [
    "06",
    "How do I add a Site or import multiple Sites?",
    "A Compliance supervisor can use the new Site workflow from Sites to enter the Site details, Provider and Program information. For bulk work, open Import under System, use the supplied CSV instructions, review validation and conflicts, and confirm the import after checking its proposed changes.",
  ],
  [
    "07",
    "How do I edit a Site address, public contacts, or perimeter?",
    "Open the Site from Sites and use its details and settings to find the relevant fields. Verify the address and map, review which contact information is public, and save the changed section. Review the perimeter against the Site location so field staff see the intended boundary.",
  ],
  [
    "08",
    "How do I review or change oversight?",
    "Open the Site and look in Oversight for its associated Programs and lead Program. A supervisor can change the lead Program. Review the Program and Site relationships before saving because they affect who oversees the Site.",
  ],
  [
    "09",
    "How do I set or change a compliance period?",
    "Open the Site and choose Compliance. Review existing periods before adding or editing a period. Use the form to confirm the dates, check requirements and assigned Compliance manager where applicable. Review validation and any letter preview before confirming. Use the period controls to end a requirement explicitly when appropriate.",
  ],
  [
    "10",
    "How do I review compliance letters?",
    "Open the Site's Compliance section and review the letter history and delivery status. Review the recipients and dates before sending a letter. If the dashboard asks for a phone number, update My profile and return to the saved draft.",
  ],
  [
    "11",
    "How do I manage Site Managers and their assignments?",
    "Use Managers to find the person's existing record, or open the Site's manager and access controls. A supervisor can manage Site Manager assignments. Check existing affiliations and assignments before creating a person or transferring their affiliation. Removing a Site assignment and revoking a device are separate actions.",
  ],
  [
    "12",
    "How do I invite someone or recover field-app access?",
    "Open the relevant Site or Provider access controls, confirm the intended person and role, and use the invitation or enrollment action offered there. Check enrollment status before creating a replacement. Treat enrollment links and codes as private and share them only with the intended recipient.",
  ],
  [
    "13",
    "How do I remove access from a lost or replaced device?",
    "Open the relevant Site's access controls and review the device or enrollment identity before revoking it. Use the narrowest device scope that covers the issue and read the confirmation carefully. Check the resulting status before arranging enrollment on a replacement device.",
  ],
  [
    "14",
    "How do I manage a Provider Manager?",
    "Compliance managers and supervisors can open Provider managers under Manage or open the Provider record. Verify the Provider and the person's membership before issuing or revoking enrollment. Provider Manager enrollment applies to the Provider's active Sites.",
  ],
  [
    "15",
    "How do I manage dashboard users?",
    "Compliance supervisors can open User management under System and invite dashboard administrators or manage existing roles and access. Look up the person before creating an invitation and choose the role needed for their job. This is separate from Site and Provider enrollment for the field app.",
  ],
  [
    "16",
    "How do I review a Program and its staff?",
    "Open Providers & Programs and select the Program. Review its department, staff and Site relationships there. Use the staff and assignment controls offered for your role. Check the Site's Oversight section to confirm which Program is lead.",
  ],
  [
    "17",
    "Where do I start analyzing activity?",
    "Open Overview under Analyze. Set the reporting period and narrow the Sites using the available filters. Open a Site row for a Site-level view. Confirm the period and scope before comparing counts, rates, or response metrics.",
  ],
  [
    "18",
    "How do I find an overdue issue or inspect a check?",
    "Open Raw data under Analyze. Choose Issues for issue records and filter Response state by Overdue, or choose Checks for perimeter check records. Check the reporting period and any Site filters. Open a record to inspect its available details and follow related records.",
  ],
  [
    "19",
    "What is counted in Checks and Issues?",
    "Raw data Checks contains perimeter checks. Completed checks are dated by completion and unfinished checks by start. Issues can come from perimeter checks or single problem reports and are selected by issue creation date. One check may have multiple issues or none.",
  ],
  [
    "20",
    "How do I compare periods and export results?",
    "Use Trends under Analyze to compare activity over time and verify metric and filter definitions before comparing groups. Use Raw data for filtered exports where offered. Generate Site reports from Overview and return to Past reports to see their status and download available results.",
  ],
  [
    "21",
    "Why is a new record missing from Insights?",
    "Insights reads the latest available reporting snapshot. Recent field activity can appear later. Check the selected period, Sites and filters, and verify that you are using the intended view and date definition before interpreting a zero or missing row.",
  ],
  [
    "22",
    "What does System status show?",
    "Compliance supervisors open System status under System to monitor operational activity since Pacific midnight. It shows Site activity, analysis outcomes, submissions, checks, issues, actions, deletions and duplicates. System status includes inactive Sites and Sites without a check requirement. Its operational counts have different definitions from Insights.",
  ],
  [
    "23",
    "How do I interpret pending or failed analysis?",
    "System status reports pending analysis separately. Analysis health divides successful final outcomes by successful plus failed final outcomes for submissions received today. An empty denominator means there are no final outcomes yet. Open the relevant Site and reporting category for more detail.",
  ],
  [
    "24",
    "How do I manage silent 311 filing?",
    "Compliance supervisors use the Control tab of System status for the global silent filing switch. Review the confirmation and expected effects before changing it. This control governs background silent filing and does not disable user-confirmed manual filing.",
  ],
  [
    "25",
    "What is the rubric and who can edit it?",
    "The Good Neighbor rubric guides which street conditions the app identifies and what actions it recommends. Categories describe what the app looks for. Response rules use factors such as severity, time of observation, and answers to Yes/No questions to select a task instruction and action type. Compliance supervisors can open System → Categories and rules where the editor is enabled. The Live tab shows the rubric in use, Draft is for editing, and Releases shows publication history.",
  ],
  [
    "26",
    "Can the dashboard determine whether a Site complies?",
    "Use recorded checks, issues, actions, and the Site's configured compliance periods as evidence. Confirm the funding department's written requirements and any additional monitoring evidence before drawing a conclusion. The help chat can explain screens and show supported counts, but cannot determine contractual compliance or make changes.",
  ],
  [
    "27",
    "Can I ask about dashboard data in this chat?",
    "Ask for counts of issues, perimeter checks, complaints or proactive care logs, citywide or for a named Site and reporting period. You can also ask for breakdowns of issues or checks, such as severe issues by category, or today's active Site count if your role permits it. The response names the period and source. Open the linked dashboard view to investigate individual records.",
  ],
  [
    "28",
    "How do I verify staff training or record a Training Check-in?",
    "Open Training under Manage and select the session. In Check-in, search for the attendee, review the matching record, and confirm the details before saving. Use Check in a walk-in when the person is not on the invitee list. If the session is closed, reopen it before checking anyone in. Use Attendance to verify who checked in and Groups to review assignments. The help chat cannot look up individual attendance.",
  ],
  [
    "29",
    "How do I submit or review 311 reports from the dashboard?",
    "Review the Site's 311 settings in its record. Supervisors should check the intended Sites and changed values before confirming a Sites directory batch change where available. To review an issue and its recorded response, open it from Raw data. Refer ticket-specific questions to the responsible team.",
  ],
  [
    "30",
    "Where do I find complaint records or proactive care logs?",
    "Open Raw data and switch to Complaints or Proactive care. Set the reporting period and Site filters. Select a complaint to review the original submission or summary if your account has access. Reporting coverage can differ from the Checks and Issues views. A missing record or unavailable detail is not evidence that no complaint was made.",
  ],
  [
    "31",
    "How do I deactivate a Site that has closed?",
    "A Compliance supervisor opens the Site and uses its Settings and Deactivate site controls. Confirm the exact Site name and review the effects on the directory and assignments. The associated Program and manager records remain available.",
  ],
  [
    "32",
    "What does an overdue response mean?",
    "In Insights, filter Raw data Issues by Response state. Overdue indicates the response deadline passed before a qualifying response was recorded as of the snapshot evaluation. A late response is a separate state. Apply the reporting period carefully because the Issues list selects records by when the issue was created.",
  ],
  [
    "33",
    "Why do check counts differ between System status and Insights?",
    "System status counts perimeter checks started since Pacific midnight and groups them by their current status. Insights applies the chosen period to completion time for completed checks and start time for unfinished checks, using a reporting snapshot. Compare only metrics with the same population and dates.",
  ],
  [
    "34",
    "How do I retrieve a report I generated earlier?",
    "Open Past reports under Analyze and check the status. Download completed files while they are available. If a file has expired, return to the view where you generated it, reproduce the intended filters or Site selection and request it again.",
  ],
  [
    "35",
    "How can I tell whether a count covers the full reporting period?",
    "Read the coverage and snapshot notes in Insights. The dashboard can show a partial period when reporting started after the period began, or when undated records are excluded. A stale snapshot can omit more recent activity. Use the same reporting period, date definition and filters when comparing numbers.",
  ],
  [
    "36",
    "What is a provider manager?",
    "A provider manager is a role in the Good Neighbor app that has access to all sites connected to that provider. The provider manager can conduct perimeter checks and report data on any of those sites, and see data across all those sites.",
  ],
  [
    "37",
    "What is a site manager?",
    "A site manager is a role in the Good Neighbor app that has access to a specific site. The site manager can conduct perimeter checks and report data at that specific site. A given person can be a site manager across multiple sites, in which case they can switch between those sites. A site manager can add other team members via their app.",
  ],
  [
    "38",
    "How do I set up a training session or export attendance?",
    "Open Training under Manage and choose New training. Enter the session name and date, set the group count and capacity, upload the invite roster, and choose Start training. Use the session’s Attendance, Groups, Invitations, and Notes tabs to review its records. When check-in is complete, close it and choose Export session records.",
  ],
].map(([number, title, text]) => ({ id: `DASH-${number}`, title, text }));
