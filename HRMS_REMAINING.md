# BIZLEDGER V5 — REMAINING HRMS IMPROVEMENTS

Act as a senior full-stack ERP developer, PostgreSQL architect and Indian payroll specialist.

Upgrade the existing BizLedger HRMS implementation using the following requirements.

## 0. Mandatory execution rules

- Inspect only relevant source files and dependencies.
- Do not scan the entire repository unnecessarily.
- Do not recreate existing working modules.
- Reuse existing APIs, components, database tables, utilities and design patterns.
- Modify only affected code.
- Preserve existing UI theme, navigation and responsive design.
- Preserve historical records and production data.
- Use incremental, backward-compatible database migrations.
- Do not modify unrelated ERP modules.
- Do not generate lengthy explanations, planning documents or repeated summaries.
- Do not output complete source files in chat. Edit files directly.
- Implement requirements instead of merely suggesting solutions.
- Do not use mock data, fake statutory identifiers or placeholder calculations in production.
- If a requirement is already correctly implemented, skip it.
- Run targeted tests after each phase.
- Report only modified files, test results, unresolved issues and required configuration.
- Never claim completion when functionality remains untested.

## 1. P0 — Correct payroll deduction accounting

Reference: `apps/api/src/routes/hr-payroll.ts:175–210`

Problem: Fixed employee deductions and custom deductions are combined with statutory TDS.

Requirements:
- Separate statutory TDS from all other deductions.
- Add configurable ledger mapping for each salary component.
- Support independent PF, ESI, professional tax, TDS, loan recovery, salary advance, canteen, insurance and miscellaneous deduction accounts.
- Separate employee deductions from employer contributions.
- Post salary expenses, employer contribution expenses, statutory liabilities and net salary payable correctly.
- Preserve existing historical journal entries.
- Implement authorized correction/reversal workflows for incorrect historical postings.
- Reject payroll posting if mandatory ledger mappings are missing.

Acceptance:
- Actual TDS of ₹500 and other deductions of ₹500 must produce TDS payable of ₹500, not ₹1,000.
- Total journal debits must equal credits.
- Payroll register, salary payable and statutory ledgers must reconcile.

## 2. P0 — Prevent concurrent salary overpayment

Reference: `routes/hr-payroll.ts:534–615`

Requirements:
- Acquire PostgreSQL row locks before calculating remaining salary payable.
- Reload payroll/payment balances inside the transaction.
- Reject zero, negative and excessive payments.
- Require idempotency keys for salary payments.
- Prevent duplicate payment references where appropriate.
- Atomically update payment records, payroll status and journal entries.
- Protect payment reversals against duplicate execution.
- Support authorized partial payments.
- Enforce financial period locking.

Acceptance:
- Against ₹50,000 outstanding, two concurrent ₹40,000 requests must not create ₹80,000 in payments.
- Repeated identical requests must not generate duplicate journals.
- Failed transactions must leave no partial records.

## 3. P0 — Complete HR and payroll security

References: `routes/hr-payroll.ts`, `routes/hr-v1.ts`, `db-hrms.ts`, `enterprise-utils.ts`.

Requirements:
- Enforce company and authorized branch scope on every HR endpoint.
- Restrict company-wide payroll processing to authorized company-level administrators.
- Restrict branch users to permitted employee records.
- Apply access restrictions to payslips, payroll reports, bank details, documents, statutory exports and payment batches.
- Employees must access only their own self-service records.
- Validate referenced employee, branch, department and payroll IDs.
- Separate view, create, edit, approve, post, pay, reverse and export permissions.
- Prevent unauthorized salary disclosure.
- Mask PAN, Aadhaar, bank account, UAN and ESI identifiers according to permissions.
- Encrypt sensitive information where appropriate.
- Exclude confidential employee information from application logs.
- Audit salary revisions, bank changes, payroll approvals and payments.
- Enforce maker-checker approval for sensitive financial operations.

Acceptance:
- Branch A users cannot access Branch B salaries through direct API calls, modified URLs, exports or request parameters.
- Employees cannot download another employee's payslip.
- View-only users cannot modify or approve payroll.

## 4. P0 — Remove legacy payroll approval bypass

Reference: `routes/hr-crm-mfg.ts:308–406`

Requirements:
- Identify legacy payroll creation and posting endpoints.
- Route legacy operations through the new approved payroll service or safely disable obsolete write operations.
- Preserve historical payroll viewing.
- Prevent direct salary posting without required approval.
- Maintain one authoritative payroll workflow:

DRAFT → PREPARED → APPROVED → POSTED → PARTIALLY PAID → PAID.

- Support authorized cancellation and reversal.
- Prevent invalid status transitions.
- Prevent self-approval where maker-checker rules apply.
- Preserve existing database uniqueness protections.

Acceptance:
- Legacy APIs cannot bypass approval.
- Unapproved payroll cannot be posted or paid.
- Repeated posting cannot create duplicate accounting entries.

## 5. P0 — Correct payable days and salary proration

Reference: `routes/hr-payroll.ts:81–113`

Remove approximate working-day calculation based on calendar days minus four.

Requirements:
- Calculate actual working days using employee shift, weekly offs, holiday calendar and employment dates.
- Support configurable calendar-day, working-day and fixed-day salary policies.
- Handle joining and resignation within the same month.
- Handle February, leap years and months with different lengths.
- Handle mid-month transfers and salary revisions.
- Include paid leave, unpaid leave, half-day attendance and authorized overtime.
- Prevent double deduction of loss of pay.
- Calculate leave spanning multiple payroll months correctly.
- Use deterministic currency rounding.

Acceptance:
- Correct salary for mid-month joining and exit.
- Correct salary for employees working different weekly-off schedules.
- Half-day unpaid absence produces the configured half-day deduction.
- Identical inputs produce identical payroll results.

## 6. P0 — Attendance closing and payroll integration

Reference: `routes/hr-v1.ts:647–682`

Requirements:
- Generate expected attendance dates for every active employee.
- Identify missing attendance records before closing.
- Distinguish present, absent, half-day, paid leave, unpaid leave, holiday, weekly off and missing attendance.
- Prevent attendance closing when unresolved mandatory records exist.
- Require closed attendance before payroll preparation.
- Permit exemptions only through authorized, audited approval.
- Store immutable attendance snapshots used by payroll.
- Prevent unauthorized modification of closed attendance.
- Implement controlled reopening and payroll recalculation.
- Correct overnight shifts and cross-month attendance.
- Validate duplicate punches and overlapping attendance records.

Acceptance:
- Missing attendance must not silently produce full salary.
- Closed attendance cannot be changed without authorized reopening.
- Posted payroll retains its original attendance snapshot.

## 7. P0 — Complete Indian statutory rule engine

Reference: `apps/api/src/hrms-engine.ts:348–440`

Replace hardcoded and approximate statutory calculations with effective-dated configurable rules.

Requirements:
- Create statutory rule versions with effective-from and effective-to dates.
- Support company, state, establishment and employee eligibility.
- Store rule sources and verification status.
- Calculate applicable EPF, EPS, EDLI and administration charges separately.
- Support employee-specific pension eligibility and contribution limits.
- Implement ESI eligibility and contribution-period continuity.
- Implement professional tax according to applicable state/local authority rules.
- Remove default Kerala professional tax fallback for unsupported states.
- Support Labour Welfare Fund where applicable.
- Support gratuity eligibility and final settlement.
- Implement financial-year-specific income tax regimes, slabs, deductions, rebates, surcharge, cess and marginal relief.
- Calculate salary TDS using projected annual taxable income, previous employment income, year-to-date earnings and TDS already deducted.
- Handle bonus, arrears, taxable benefits and exemptions.
- Store the statutory rule version used for each payroll calculation.
- Do not retrospectively change posted payroll when rules are updated.
- Block statutory finalization when applicable rules are missing or unverified.

Verify statutory rates and eligibility against applicable official government sources. Do not invent rates or assume every employee has identical eligibility.

Acceptance:
- Unsupported jurisdictions produce a configuration error rather than an approximate deduction.
- Historical payroll remains unchanged after statutory rate updates.
- Employee and employer statutory liabilities reconcile independently.

## 8. P1 — Statutory exports and remittance reconciliation

Reference: `routes/hr-payroll.ts:676–749`

Requirements:
- Complete EPF ECR export using applicable verified filing format.
- Complete ESIC contribution export.
- Support professional tax and Labour Welfare Fund reports where applicable.
- Provide salary TDS working statements, Form 24Q preparation data and Form 16 preparation data.
- Validate mandatory employee statutory identifiers before export.
- Clearly distinguish draft reports from verified filing-ready exports.
- Separate internal payment references from government challan numbers.
- Never generate fake government challan numbers.
- Record actual challan number, payment date, amount, bank reference and statutory period.
- Support partial remittance and outstanding statutory liabilities.
- Reconcile statutory payments against payroll liabilities.
- Provide authorized remittance reversal.

Acceptance:
- Export totals reconcile with payroll and general ledger.
- Government challan numbers are never fabricated.
- Duplicate statutory payments are prevented.

## 9. P1 — Correct salary formula engine

Reference: `routes/hr-payroll.ts:114–149`

Requirements:
- Replace order-dependent salary component evaluation with dependency-based calculation.
- Support BASIC, HRA, GROSS, CTC, payable days, overtime and approved component references.
- Define gross earnings independently of deductions.
- Detect circular dependencies and invalid formulas.
- Prevent unrestricted JavaScript execution.
- Reject division by zero, NaN, infinity and invalid negative amounts.
- Support effective-dated salary structures and employee salary assignments.
- Handle mid-month revisions, arrears and prorated components.
- Support fixed amount, percentage and formula-based components.
- Configure taxable, PF-applicable, ESI-applicable and other statutory component attributes.
- Store formula versions and calculation breakdowns.
- Provide payroll preview before approval.

Acceptance:
- A deduction based on 5% of ₹30,000 gross must calculate ₹1,500.
- Circular formulas must be rejected.
- Component creation order must not change results.

## 10. P1 — Complete existing payroll frontend

Reference: `apps/web/src/app/payroll/page.tsx`

Reuse existing backend endpoints. Do not create duplicate APIs.

Add missing interfaces for:
- Employee salary assignments.
- Effective-dated salary revisions.
- Salary component ledger mapping.
- Payroll preview and calculation breakdown.
- Employee-wise payroll details.
- Partial salary payment amount.
- Bank account selection.
- Payment date and transaction reference.
- Payment reversal with reason.
- Employee loans and advances.
- Loan repayment schedule.
- Final settlement preparation and approval.
- Statutory rule configuration.
- Statutory exports and remittance reconciliation.
- Payroll approval history.
- Validation errors and missing configuration indicators.

Requirements:
- Permission-based buttons and screens.
- Loading, empty and error states.
- Search, filters, pagination and export.
- Confirmation dialogs for financial operations.
- Disable repeated submission while requests are processing.
- Preserve existing visual design.

## 11. P1 — Employee management enhancements

Extend existing employee master; do not rebuild it.

Add:
- Secure employee document uploads.
- Document type, issue date and expiry date.
- Document expiry reminders.
- Employment history.
- Branch transfer history.
- Department/designation changes.
- Promotion and increment history.
- Reporting manager changes.
- Probation and confirmation tracking.
- Emergency contacts and dependants.
- Authorized employee exit checklist.
- Appointment, confirmation, experience and relieving letters.

Preserve historical assignments using effective dates. Do not overwrite employment history.

## 12. P1 — Attendance enhancements

Extend existing attendance engine.

Add:
- Employee-wise shift roster.
- Rotational shifts.
- Attendance regularization requests.
- Manager approval/rejection.
- Bulk attendance Excel/CSV import with preview and validation.
- Duplicate import prevention.
- Overtime request and approval.
- Late arrival and early departure policies.
- Grace period configuration.
- Compensatory off generation.
- Monthly attendance register.
- Branch and department attendance reports.
- Missing punch correction.

Optional integration:
- Biometric attendance device adapter.
- GPS attendance with consent and appropriate privacy controls.

Do not require external hardware for normal attendance operation.

## 13. P1 — Leave management enhancements

Extend existing leave type and accrual engine.

Add:
- Configurable multi-level approval.
- Leave eligibility by employee category.
- Leave carry-forward and expiry.
- Maximum accumulation.
- Leave encashment.
- Compensatory off.
- Half-day leave.
- Joining-date-based accrual.
- Probation leave restrictions.
- Configurable holiday/weekly-off treatment.
- Negative balance policy.
- Leave without pay integration.
- Overlapping leave prevention.
- Team leave calendar.
- Approved leave cancellation and balance restoration.

Use transactional leave balance updates and immutable leave ledger entries.

Acceptance:
- Concurrent approvals cannot exceed available balance.
- Cancelled leave restores the correct balance once.
- Cross-month leave affects the correct payroll periods.

## 14. P1 — Complete salary payments and employee settlement

Extend existing payroll payment and final settlement APIs.

Add:
- Employee-specific salary payment allocation.
- Bulk salary payment batches.
- Bank transfer export with configurable bank formats.
- Unpaid and partially paid salary reports.
- Payment reconciliation.
- Salary arrears and retrospective adjustments.
- Bonus and incentive processing.
- Approved overtime payments.
- Salary advance and employee loan recovery.
- Loan balance and installment tracking.
- Final settlement including outstanding salary, eligible leave encashment, gratuity, notice pay, loans, advances and applicable deductions.
- Professional downloadable PDF payslips.
- Authorized payroll reversal and adjustment workflow.

Accounting:
- Payroll posting credits Salary Payable.
- Actual payment debits Salary Payable and credits Bank/Cash.
- Employee advances and loans use appropriate receivable accounts.
- Statutory remittance debits the corresponding liability.
- Reversals must reference original transactions.

Do not directly edit posted financial journals.

## 15. P2 — Recruitment and onboarding

Extend existing requisition and candidate modules.

Add:
- Vacancy approval.
- Candidate pipeline.
- Interview scheduling.
- Interviewer assignment.
- Candidate evaluation and scorecards.
- Offer letter generation.
- Offer acceptance/rejection.
- Joining date tracking.
- Onboarding checklist.
- Document verification.
- Probation review.
- Candidate-to-employee conversion validation.
- Duplicate employee prevention.

## 16. P2 — Performance management and FMCG incentives

Extend existing incentive functionality.

Add:
- Appraisal cycles.
- Employee goals and KPI assignments.
- Manager and employee reviews.
- Rating and weight configuration.
- Performance score calculation.
- Increment recommendations.
- Promotion recommendations.
- Incentive approval and payroll integration.

For distribution employees, support configurable:
- Sales volume achievement.
- DGP.
- SBD.
- Productivity.
- SRN.
- Collection achievement.
- Delivery performance.
- Travel and daily allowances.

Do not hardcode business-specific KPI definitions. Use configurable targets, formulas, measurement units and reporting periods.

Prevent duplicate incentive payments and reconcile approved incentives with payroll.

## 17. P2 — Employee self-service enhancements

Extend existing self-service portal.

Add:
- Attendance correction requests.
- Reimbursement claims.
- Travel expense claims.
- Document requests.
- Leave calendar.
- Payslip history and PDF downloads.
- Tax declarations.
- Loan and advance balances.
- Profile update requests.
- Bank detail change approval.
- Request status tracking.
- Notifications for approvals and rejections.

Employees must not directly modify approved salary, statutory or bank records.

## 18. P1 — HR reports and dashboard

Extend existing reports without duplicating working reports.

Add:
- Employee master register.
- Branch-wise and department-wise manpower.
- Joining and resignation reports.
- Employee turnover.
- Daily and monthly attendance.
- Missing attendance.
- Overtime.
- Leave balance and utilization.
- Monthly salary register.
- Employee salary history.
- Branch-wise salary cost.
- Department-wise salary cost.
- Salary payable ageing.
- Unpaid salary.
- Employee loan outstanding.
- Statutory liability and remittance reconciliation.
- Payroll variance against previous month.
- Full and final settlement report.
- Recruitment pipeline.
- Performance and incentive reports.

Support authorized filters, drill-down, Excel/CSV export and printable reports.

All dashboard figures must come from actual records, not static sample values.

## 19. Database and migration requirements

- Inspect existing migrations, especially `006_hrms_core.sql`.
- Extend existing tables where suitable.
- Add new tables only where existing structures cannot support requirements.
- Use business ID and appropriate branch/employee relationships.
- Add foreign keys, unique constraints and validation constraints.
- Use numeric/decimal types for monetary values.
- Add indexes for business, branch, employee, payroll period and status.
- Add optimistic versioning or row locking for concurrent updates.
- Maintain effective-dated history.
- Maintain immutable posted payroll snapshots.
- Store statutory rule versions and salary calculation breakdowns.
- Maintain audit records for sensitive operations.
- Ensure migrations work on existing populated databases.
- Never drop existing production tables or reset historical data.
- Test migrations on an isolated database before deployment.

## 20. Mandatory acceptance and regression tests

Add targeted automated tests for:

1. Correct deduction ledger mapping.
2. Concurrent salary payment protection.
3. Duplicate payroll prevention.
4. Payroll approval enforcement.
5. Legacy endpoint bypass prevention.
6. Branch and company isolation.
7. Employee self-service authorization.
8. Joining and exit in the same month.
9. February and leap-year payroll.
10. Holiday and weekly-off calculations.
11. Missing attendance blocking payroll.
12. Half-day and unpaid leave calculations.
13. Leave crossing payroll months.
14. Concurrent leave approval.
15. Overnight shifts.
16. Salary formula dependencies.
17. Circular formula rejection.
18. Mid-month salary revision.
19. Effective-dated statutory rules.
20. Unsupported statutory jurisdiction.
21. Salary TDS year-to-date calculation.
22. Partial salary payments.
23. Payment reversal.
24. Statutory remittance reconciliation.
25. Employee loan recovery.
26. Final settlement.
27. Financial period locking.
28. Payroll and general ledger reconciliation.
29. Migration compatibility with existing records.
30. Existing non-HR ERP regression tests.

Use real database integration tests for concurrency and transaction integrity. Mock external services only where necessary.

## 21. Execution sequence

Phase A: Sections 1–7 — critical security, payroll, attendance and statutory corrections.

Phase B: Sections 8–10 — statutory exports, formula engine and frontend integration.

Phase C: Sections 11–14 — employee, attendance, leave and settlement enhancements.

Phase D: Sections 15–18 — recruitment, performance, self-service and reports.

Apply database requirements and targeted tests throughout all phases.

Do not proceed to the next phase if critical tests fail.

## 22. Final output

After implementation, provide only:

- Completed requirement IDs.
- Modified files.
- New migrations.
- Tests passed/failed.
- Remaining blockers.
- Required environment variables or configuration.
- Deployment instructions.

Keep the final report concise. Do not repeat this specification.

Start implementation directly.