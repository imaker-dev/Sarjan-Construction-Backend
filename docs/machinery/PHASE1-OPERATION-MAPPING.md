# Machinery Phase 1 — Operation Mapping Table (280 keys)

Uniform columns (stated once, apply to every row): **existing catalogue match = none** for all 280 keys; canonical key = supplied key; new catalogue entry required = yes for all 280; auto-assignment = **department-inheritance** (seeded on MACHINERY-category departments, inherited derivationally by members — no per-employee rows); scopes proposed = COMPANY+HEAD_OFFICE+PROJECT+SITE for all 280. Sens/Inh values are PROPOSED (the packet has group notes but no authoritative per-key matrix) — rule-based, exceptions listed in the plan.

| # | Supplied key (= canonical) | Sens | Inh | Endpoint / API permission |
|---|---|---|---|---|
| **G1** | **Department setup and team administration** | | | |
| 1 | `MACHINERY_DEPARTMENT_VIEW` | no | yes | `GET /api/v1/departments/:id` — DEPARTMENT_READ |
| 2 | `MACHINERY_TEAM_VIEW` | no | yes | `GET /api/v1/departments/:id/members` — DEPARTMENT_READ |
| 3 | `MACHINERY_EMPLOYEE_ONBOARD` | no | yes | `POST /api/v1/departments/:id/onboard` — EMPLOYEE_ONBOARD |
| 4 | `MACHINERY_EMPLOYEE_INVITE` | no | yes | `POST /api/v1/employees/:id/invite` — EMPLOYEE_INVITE |
| 5 | `MACHINERY_EMPLOYEE_PROFILE_UPDATE` | no | yes | `PATCH /api/v1/employees/:id` — EMPLOYEE_MANAGE |
| 6 | `MACHINERY_EMPLOYEE_MEMBERSHIP_MANAGE` | no | yes | `POST /api/v1/departments/:id/members` — EMPLOYEE_MEMBER_MANAGE |
| 7 | `MACHINERY_EMPLOYEE_SITE_SUSPEND` | no | yes | `POST /api/v1/org/sites/:id/workforce/:employeeId/suspend` — EMPLOYEE_MEMBER_MANAGE |
| 8 | `MACHINERY_EMPLOYEE_SITE_REINSTATE` | no | yes | `POST /api/v1/org/sites/:id/workforce/:employeeId/reinstate` — EMPLOYEE_MEMBER_MANAGE |
| 9 | `MACHINERY_EMPLOYEE_SITE_EXIT` | no | yes | `POST /api/v1/org/sites/:id/workforce/:employeeId/exit` — EMPLOYEE_MEMBER_MANAGE |
| 10 | `MACHINERY_RESPONSIBILITY_ASSIGN` | no | yes | business endpoint pending |
| 11 | `MACHINERY_EMPLOYEE_OPERATION_ASSIGN` | no | **no** | `POST /api/v1/employees/:id/operations` — OPERATION_EMPLOYEE_ASSIGN |
| 12 | `MACHINERY_EMPLOYEE_OPERATION_REVOKE` | no | **no** | `DELETE /api/v1/employees/:id/operations/:operationKey` — OPERATION_EMPLOYEE_ASSIGN |
| **G2** | **Operator registration and qualifications** | | | |
| 13 | `MACHINERY_OPERATOR_VIEW` | no | yes | business endpoint pending |
| 14 | `MACHINERY_OPERATOR_REGISTER` | no | yes | business endpoint pending |
| 15 | `MACHINERY_OPERATOR_UPDATE` | no | yes | business endpoint pending |
| 16 | `MACHINERY_OPERATOR_QUALIFICATION_SUBMIT` | no | yes | business endpoint pending |
| 17 | `MACHINERY_OPERATOR_QUALIFICATION_VERIFY` | no | **no** | business endpoint pending |
| 18 | `MACHINERY_OPERATOR_QUALIFICATION_REJECT` | no | **no** | business endpoint pending |
| 19 | `MACHINERY_OPERATOR_DOCUMENT_VIEW` | no | yes | business endpoint pending |
| 20 | `MACHINERY_OPERATOR_SENSITIVE_DOCUMENT_VIEW` | **yes** | **no** | business endpoint pending |
| 21 | `MACHINERY_OPERATOR_ELIGIBILITY_VIEW` | **yes** | **no** | business endpoint pending |
| 22 | `MACHINERY_OPERATOR_HISTORY_VIEW` | no | yes | business endpoint pending |
| **G3** | **Machinery register and identification** | | | |
| 23 | `MACHINERY_ASSET_VIEW` | no | yes | business endpoint pending |
| 24 | `MACHINERY_ASSET_REGISTER` | no | yes | business endpoint pending |
| 25 | `MACHINERY_ASSET_UPDATE` | no | yes | business endpoint pending |
| 26 | `MACHINERY_ASSET_ACTIVATE` | no | yes | business endpoint pending |
| 27 | `MACHINERY_ASSET_DEACTIVATE` | no | yes | business endpoint pending |
| 28 | `MACHINERY_ASSET_RETIRE` | no | **no** | business endpoint pending |
| 29 | `MACHINERY_ASSET_PHOTO_MANAGE` | no | yes | business endpoint pending |
| 30 | `MACHINERY_ASSET_CONDITION_RECORD` | no | yes | business endpoint pending |
| 31 | `MACHINERY_ASSET_HISTORY_VIEW` | no | yes | business endpoint pending |
| 32 | `MACHINERY_QR_GENERATE` | no | yes | business endpoint pending |
| 33 | `MACHINERY_QR_REISSUE` | no | yes | business endpoint pending |
| 34 | `MACHINERY_QR_REVOKE` | no | **no** | business endpoint pending |
| 35 | `MACHINERY_QR_PRINT` | no | yes | business endpoint pending |
| 36 | `MACHINERY_QR_SCAN` | no | yes | business endpoint pending |
| **G4** | **Ownership and rental management** | | | |
| 37 | `MACHINERY_OWNERSHIP_VIEW` | no | yes | business endpoint pending |
| 38 | `MACHINERY_OWNERSHIP_UPDATE` | no | yes | business endpoint pending |
| 39 | `MACHINERY_PURCHASE_DETAILS_VIEW` | **yes** | **no** | business endpoint pending |
| 40 | `MACHINERY_PURCHASE_DETAILS_RECORD` | no | yes | business endpoint pending |
| 41 | `MACHINERY_RENTAL_VIEW` | no | yes | business endpoint pending |
| 42 | `MACHINERY_RENTAL_AGREEMENT_CREATE` | no | yes | business endpoint pending |
| 43 | `MACHINERY_RENTAL_AGREEMENT_REVISE` | no | yes | business endpoint pending |
| 44 | `MACHINERY_RENTAL_EXTENSION_REQUEST` | no | yes | business endpoint pending |
| 45 | `MACHINERY_RENTAL_EXTENSION_REVIEW` | no | yes | business endpoint pending |
| 46 | `MACHINERY_RENTAL_EXTENSION_APPROVE` | no | **no** | business endpoint pending |
| 47 | `MACHINERY_RENTAL_EXTENSION_REJECT` | no | **no** | business endpoint pending |
| 48 | `MACHINERY_RENTAL_COST_VIEW` | **yes** | **no** | business endpoint pending |
| 49 | `MACHINERY_RENTAL_USAGE_VERIFY` | no | **no** | business endpoint pending |
| **G5** | **Inspection and safety clearance** | | | |
| 50 | `MACHINERY_INSPECTION_VIEW` | no | yes | business endpoint pending |
| 51 | `MACHINERY_INSPECTION_SCHEDULE` | no | yes | business endpoint pending |
| 52 | `MACHINERY_INSPECTION_ASSIGN` | no | yes | business endpoint pending |
| 53 | `MACHINERY_INSPECTION_CONDUCT` | no | yes | business endpoint pending |
| 54 | `MACHINERY_INSPECTION_SUBMIT` | no | yes | business endpoint pending |
| 55 | `MACHINERY_INSPECTION_REVIEW` | no | yes | business endpoint pending |
| 56 | `MACHINERY_INSPECTION_APPROVE` | no | **no** | business endpoint pending |
| 57 | `MACHINERY_INSPECTION_REJECT` | no | **no** | business endpoint pending |
| 58 | `MACHINERY_REINSPECTION_REQUEST` | no | yes | business endpoint pending |
| 59 | `MACHINERY_DEFECT_REPORT` | no | yes | business endpoint pending |
| 60 | `MACHINERY_DEFECT_RECTIFICATION_SUBMIT` | no | yes | business endpoint pending |
| 61 | `MACHINERY_SAFETY_HOLD_APPLY` | no | yes | business endpoint pending |
| 62 | `MACHINERY_SAFETY_HOLD_RELEASE` | no | **no** | business endpoint pending |
| **G6** | **Machine requests and booking inbox** | | | |
| 63 | `MACHINERY_REQUEST_VIEW` | no | yes | business endpoint pending |
| 64 | `MACHINERY_REQUEST_CREATE` | no | yes | business endpoint pending |
| 65 | `MACHINERY_REQUEST_UPDATE` | no | yes | business endpoint pending |
| 66 | `MACHINERY_REQUEST_SUBMIT` | no | yes | business endpoint pending |
| 67 | `MACHINERY_REQUEST_CANCEL` | no | yes | business endpoint pending |
| 68 | `MACHINERY_REQUEST_REVIEW` | no | yes | business endpoint pending |
| 69 | `MACHINERY_REQUEST_CLARIFICATION_REQUEST` | no | yes | business endpoint pending |
| 70 | `MACHINERY_REQUEST_CLARIFICATION_RESPOND` | no | yes | business endpoint pending |
| 71 | `MACHINERY_REQUEST_ACCEPT` | no | yes | business endpoint pending |
| 72 | `MACHINERY_REQUEST_PARTIALLY_ACCEPT` | no | yes | business endpoint pending |
| 73 | `MACHINERY_REQUEST_REJECT` | no | **no** | business endpoint pending |
| 74 | `MACHINERY_REQUEST_ALTERNATIVE_PROPOSE` | no | yes | business endpoint pending |
| 75 | `MACHINERY_REQUEST_ALTERNATIVE_ACCEPT` | no | yes | business endpoint pending |
| **G7** | **Availability, queue, and scheduling** | | | |
| 76 | `MACHINERY_AVAILABILITY_VIEW` | no | yes | business endpoint pending |
| 77 | `MACHINERY_SCHEDULE_VIEW` | no | yes | business endpoint pending |
| 78 | `MACHINERY_BOOKING_QUEUE_VIEW` | no | yes | business endpoint pending |
| 79 | `MACHINERY_BOOKING_CONFLICT_VIEW` | no | yes | business endpoint pending |
| 80 | `MACHINERY_RESERVATION_CREATE` | no | yes | business endpoint pending |
| 81 | `MACHINERY_RESERVATION_CANCEL` | no | yes | business endpoint pending |
| 82 | `MACHINERY_BOOKING_PRIORITY_CHANGE` | no | yes | business endpoint pending |
| 83 | `MACHINERY_BOOKING_QUEUE_OVERRIDE` | no | **no** | business endpoint pending |
| 84 | `MACHINERY_SCHEDULE_ADJUST` | no | yes | business endpoint pending |
| 85 | `MACHINERY_OPERATION_EXTENSION_REQUEST` | no | yes | business endpoint pending |
| 86 | `MACHINERY_OPERATION_EXTENSION_APPROVE` | no | **no** | business endpoint pending |
| 87 | `MACHINERY_OPERATION_EXTENSION_REJECT` | no | **no** | business endpoint pending |
| **G8** | **Allocation, operator assignment, and arrival** | | | |
| 88 | `MACHINERY_ALLOCATION_VIEW` | no | yes | business endpoint pending |
| 89 | `MACHINERY_ALLOCATION_CREATE` | no | yes | business endpoint pending |
| 90 | `MACHINERY_ALLOCATION_APPROVE` | no | **no** | business endpoint pending |
| 91 | `MACHINERY_ALLOCATION_REJECT` | no | **no** | business endpoint pending |
| 92 | `MACHINERY_ALLOCATION_CANCEL` | no | yes | business endpoint pending |
| 93 | `MACHINERY_ALLOCATION_VOUCHER_VIEW` | no | yes | business endpoint pending |
| 94 | `MACHINERY_ALLOCATION_VOUCHER_PRINT` | no | yes | business endpoint pending |
| 95 | `MACHINERY_OPERATOR_ASSIGN` | no | yes | business endpoint pending |
| 96 | `MACHINERY_OPERATOR_REASSIGN` | no | yes | business endpoint pending |
| 97 | `MACHINERY_OPERATOR_ASSIGNMENT_END` | no | yes | business endpoint pending |
| 98 | `MACHINERY_ARRIVAL_CONFIRM` | no | yes | business endpoint pending |
| 99 | `MACHINERY_ARRIVAL_ISSUE_REPORT` | no | yes | business endpoint pending |
| **G9** | **Machine start, running activity, and close** | | | |
| 100 | `MACHINERY_OPERATION_VIEW` | no | yes | business endpoint pending |
| 101 | `MACHINERY_OPERATION_START` | no | yes | business endpoint pending |
| 102 | `MACHINERY_OPERATION_PROGRESS_RECORD` | no | yes | business endpoint pending |
| 103 | `MACHINERY_OPERATION_IDLE_START` | no | yes | business endpoint pending |
| 104 | `MACHINERY_OPERATION_IDLE_END` | no | yes | business endpoint pending |
| 105 | `MACHINERY_OPERATION_DELAY_REPORT` | no | yes | business endpoint pending |
| 106 | `MACHINERY_OPERATION_WORK_QUANTITY_RECORD` | no | yes | business endpoint pending |
| 107 | `MACHINERY_OPERATION_EVIDENCE_UPLOAD` | no | yes | business endpoint pending |
| 108 | `MACHINERY_OPERATION_CLOSE` | no | yes | business endpoint pending |
| 109 | `MACHINERY_OPERATION_REVIEW` | no | yes | business endpoint pending |
| 110 | `MACHINERY_OPERATION_RETURN_FOR_CORRECTION` | no | yes | business endpoint pending |
| 111 | `MACHINERY_OPERATION_CORRECTION_REQUEST` | no | yes | business endpoint pending |
| 112 | `MACHINERY_OPERATION_CORRECTION_APPROVE` | no | **no** | business endpoint pending |
| 113 | `MACHINERY_OPERATION_HISTORY_VIEW` | no | yes | business endpoint pending |
| **G10** | **Hour-meter and odometer records** | | | |
| 114 | `MACHINERY_METER_VIEW` | no | yes | business endpoint pending |
| 115 | `MACHINERY_METER_READING_RECORD` | no | yes | business endpoint pending |
| 116 | `MACHINERY_METER_EVIDENCE_UPLOAD` | no | yes | business endpoint pending |
| 117 | `MACHINERY_METER_CORRECTION_REQUEST` | no | yes | business endpoint pending |
| 118 | `MACHINERY_METER_CORRECTION_APPROVE` | no | **no** | business endpoint pending |
| 119 | `MACHINERY_METER_REPLACEMENT_RECORD` | no | yes | business endpoint pending |
| 120 | `MACHINERY_METER_HISTORY_VIEW` | no | yes | business endpoint pending |
| **G11** | **Fuel requests, approval, issue, and consumption** | | | |
| 121 | `MACHINERY_FUEL_REQUEST_VIEW` | no | yes | business endpoint pending |
| 122 | `MACHINERY_FUEL_REQUEST_CREATE` | no | yes | business endpoint pending |
| 123 | `MACHINERY_FUEL_REQUEST_UPDATE` | no | yes | business endpoint pending |
| 124 | `MACHINERY_FUEL_REQUEST_SUBMIT` | no | yes | business endpoint pending |
| 125 | `MACHINERY_FUEL_REQUEST_CANCEL` | no | yes | business endpoint pending |
| 126 | `MACHINERY_FUEL_REQUEST_REVIEW` | no | yes | business endpoint pending |
| 127 | `MACHINERY_FUEL_REQUEST_APPROVE` | no | **no** | business endpoint pending |
| 128 | `MACHINERY_FUEL_REQUEST_PARTIALLY_APPROVE` | no | **no** | business endpoint pending |
| 129 | `MACHINERY_FUEL_REQUEST_REJECT` | no | **no** | business endpoint pending |
| 130 | `MACHINERY_FUEL_ISSUE_RECORD` | no | yes | business endpoint pending |
| 131 | `MACHINERY_FUEL_RECEIPT_CONFIRM` | no | yes | business endpoint pending |
| 132 | `MACHINERY_FUEL_RETURN_RECORD` | no | yes | business endpoint pending |
| 133 | `MACHINERY_FUEL_TRANSACTION_REVERSAL_REQUEST` | no | yes | business endpoint pending |
| 134 | `MACHINERY_FUEL_TRANSACTION_REVERSAL_APPROVE` | no | **no** | business endpoint pending |
| 135 | `MACHINERY_FUEL_LEVEL_RECORD` | no | yes | business endpoint pending |
| 136 | `MACHINERY_FUEL_CONSUMPTION_RECORD` | no | yes | business endpoint pending |
| 137 | `MACHINERY_FUEL_CONSUMPTION_REVIEW` | no | yes | business endpoint pending |
| 138 | `MACHINERY_FUEL_VARIANCE_REVIEW` | no | yes | business endpoint pending |
| 139 | `MACHINERY_FUEL_LEDGER_VIEW` | no | yes | business endpoint pending |
| 140 | `MACHINERY_FUEL_VOUCHER_PRINT` | no | yes | business endpoint pending |
| **G12** | **Breakdown reporting and response** | | | |
| 141 | `MACHINERY_BREAKDOWN_VIEW` | no | yes | business endpoint pending |
| 142 | `MACHINERY_BREAKDOWN_REPORT` | no | yes | business endpoint pending |
| 143 | `MACHINERY_BREAKDOWN_TRIAGE` | no | yes | business endpoint pending |
| 144 | `MACHINERY_BREAKDOWN_TECHNICIAN_ASSIGN` | no | yes | business endpoint pending |
| 145 | `MACHINERY_BREAKDOWN_PROGRESS_UPDATE` | no | yes | business endpoint pending |
| 146 | `MACHINERY_BREAKDOWN_EVIDENCE_UPLOAD` | no | yes | business endpoint pending |
| 147 | `MACHINERY_BREAKDOWN_RESOLUTION_SUBMIT` | no | yes | business endpoint pending |
| 148 | `MACHINERY_BREAKDOWN_RESOLUTION_VERIFY` | no | **no** | business endpoint pending |
| 149 | `MACHINERY_BREAKDOWN_CLOSE` | no | yes | business endpoint pending |
| 150 | `MACHINERY_BREAKDOWN_REOPEN` | no | **no** | business endpoint pending |
| 151 | `MACHINERY_DOWNTIME_VIEW` | no | yes | business endpoint pending |
| 152 | `MACHINERY_DOWNTIME_CORRECTION_APPROVE` | no | **no** | business endpoint pending |
| **G13** | **Maintenance, servicing, and spare parts** | | | |
| 153 | `MACHINERY_MAINTENANCE_VIEW` | no | yes | business endpoint pending |
| 154 | `MACHINERY_MAINTENANCE_JOB_CREATE` | no | yes | business endpoint pending |
| 155 | `MACHINERY_MAINTENANCE_JOB_APPROVE` | no | **no** | business endpoint pending |
| 156 | `MACHINERY_MAINTENANCE_JOB_REJECT` | no | **no** | business endpoint pending |
| 157 | `MACHINERY_MAINTENANCE_TECHNICIAN_ASSIGN` | no | yes | business endpoint pending |
| 158 | `MACHINERY_MAINTENANCE_VENDOR_ASSIGN` | no | yes | business endpoint pending |
| 159 | `MACHINERY_MAINTENANCE_START` | no | yes | business endpoint pending |
| 160 | `MACHINERY_MAINTENANCE_PROGRESS_UPDATE` | no | yes | business endpoint pending |
| 161 | `MACHINERY_SPARE_PART_REQUEST` | no | yes | business endpoint pending |
| 162 | `MACHINERY_SPARE_PART_RECEIPT_CONFIRM` | no | yes | business endpoint pending |
| 163 | `MACHINERY_SPARE_PART_USAGE_RECORD` | no | yes | business endpoint pending |
| 164 | `MACHINERY_SPARE_PART_RETURN_RECORD` | no | yes | business endpoint pending |
| 165 | `MACHINERY_MAINTENANCE_COST_SUBMIT` | no | yes | business endpoint pending |
| 166 | `MACHINERY_MAINTENANCE_COMPLETION_SUBMIT` | no | yes | business endpoint pending |
| 167 | `MACHINERY_MAINTENANCE_COMPLETION_VERIFY` | no | **no** | business endpoint pending |
| 168 | `MACHINERY_RETURN_TO_SERVICE_AUTHORIZE` | no | **no** | business endpoint pending |
| 169 | `MACHINERY_MAINTENANCE_HISTORY_VIEW` | no | yes | business endpoint pending |
| **G14** | **Transfers, replacements, and location** | | | |
| 170 | `MACHINERY_LOCATION_VIEW` | no | yes | business endpoint pending |
| 171 | `MACHINERY_LOCATION_UPDATE` | no | yes | business endpoint pending |
| 172 | `MACHINERY_TRANSFER_REQUEST` | no | yes | business endpoint pending |
| 173 | `MACHINERY_TRANSFER_REVIEW` | no | yes | business endpoint pending |
| 174 | `MACHINERY_TRANSFER_APPROVE` | no | **no** | business endpoint pending |
| 175 | `MACHINERY_TRANSFER_REJECT` | no | **no** | business endpoint pending |
| 176 | `MACHINERY_TRANSFER_CANCEL` | no | yes | business endpoint pending |
| 177 | `MACHINERY_TRANSFER_DISPATCH` | no | yes | business endpoint pending |
| 178 | `MACHINERY_TRANSFER_RECEIVE` | no | yes | business endpoint pending |
| 179 | `MACHINERY_TRANSFER_DISCREPANCY_REPORT` | no | yes | business endpoint pending |
| 180 | `MACHINERY_REPLACEMENT_REQUEST` | no | yes | business endpoint pending |
| 181 | `MACHINERY_REPLACEMENT_APPROVE` | no | **no** | business endpoint pending |
| 182 | `MACHINERY_REPLACEMENT_REJECT` | no | **no** | business endpoint pending |
| 183 | `MACHINERY_REPLACEMENT_CONFIRM` | no | yes | business endpoint pending |
| 184 | `MACHINERY_MOVEMENT_HISTORY_VIEW` | no | yes | business endpoint pending |
| **G15** | **Rental return and off-hire** | | | |
| 185 | `MACHINERY_OFFHIRE_VIEW` | no | yes | business endpoint pending |
| 186 | `MACHINERY_OFFHIRE_REQUEST` | no | yes | business endpoint pending |
| 187 | `MACHINERY_OFFHIRE_APPROVE` | no | **no** | business endpoint pending |
| 188 | `MACHINERY_OFFHIRE_REJECT` | no | **no** | business endpoint pending |
| 189 | `MACHINERY_OFFHIRE_CANCEL` | no | yes | business endpoint pending |
| 190 | `MACHINERY_RETURN_INSPECTION_RECORD` | no | yes | business endpoint pending |
| 191 | `MACHINERY_RETURN_DISPATCH` | no | yes | business endpoint pending |
| 192 | `MACHINERY_VENDOR_HANDOVER_RECORD` | no | yes | business endpoint pending |
| 193 | `MACHINERY_VENDOR_ACKNOWLEDGEMENT_RECORD` | no | yes | business endpoint pending |
| 194 | `MACHINERY_OFFHIRE_DATE_CONFIRM` | no | yes | business endpoint pending |
| 195 | `MACHINERY_RENTAL_CLOSE` | no | **no** | business endpoint pending |
| 196 | `MACHINERY_RETURN_DOCUMENT_PRINT` | no | yes | business endpoint pending |
| **G16** | **Documents and renewals** | | | |
| 197 | `MACHINERY_DOCUMENT_VIEW` | no | yes | business endpoint pending |
| 198 | `MACHINERY_DOCUMENT_UPLOAD` | no | yes | business endpoint pending |
| 199 | `MACHINERY_DOCUMENT_SUBMIT` | no | yes | business endpoint pending |
| 200 | `MACHINERY_DOCUMENT_VERIFY` | no | **no** | business endpoint pending |
| 201 | `MACHINERY_DOCUMENT_REJECT` | no | **no** | business endpoint pending |
| 202 | `MACHINERY_DOCUMENT_REUPLOAD_REQUEST` | no | yes | business endpoint pending |
| 203 | `MACHINERY_DOCUMENT_REPLACE` | no | yes | business endpoint pending |
| 204 | `MACHINERY_DOCUMENT_ARCHIVE` | no | yes | business endpoint pending |
| 205 | `MACHINERY_DOCUMENT_HISTORY_VIEW` | no | yes | business endpoint pending |
| 206 | `MACHINERY_DOCUMENT_EXPIRY_VIEW` | no | yes | business endpoint pending |
| 207 | `MACHINERY_DOCUMENT_RENEWAL_REQUEST` | no | yes | business endpoint pending |
| **G17** | **Expenses and supporting bills** | | | |
| 208 | `MACHINERY_EXPENSE_SUBMIT` | no | yes | business endpoint pending |
| 209 | `MACHINERY_EXPENSE_REVIEW` | no | yes | business endpoint pending |
| 210 | `MACHINERY_REPAIR_QUOTATION_SUBMIT` | no | yes | business endpoint pending |
| 211 | `MACHINERY_REPAIR_QUOTATION_TECHNICAL_REVIEW` | no | yes | business endpoint pending |
| 212 | `MACHINERY_VENDOR_BILL_SUBMIT` | no | yes | business endpoint pending |
| 213 | `MACHINERY_VENDOR_BILL_USAGE_VERIFY` | no | **no** | business endpoint pending |
| 214 | `MACHINERY_RENTAL_BILL_USAGE_VERIFY` | no | **no** | business endpoint pending |
| 215 | `MACHINERY_PAYMENT_STATUS_VIEW` | **yes** | **no** | business endpoint pending |
| **G18** | **Dashboards, reports, and export** | | | |
| 216 | `MACHINERY_DASHBOARD_VIEW` | no | yes | business endpoint pending |
| 217 | `MACHINERY_REGISTER_REPORT_VIEW` | no | yes | business endpoint pending |
| 218 | `MACHINERY_AVAILABILITY_REPORT_VIEW` | no | yes | business endpoint pending |
| 219 | `MACHINERY_BOOKING_REPORT_VIEW` | no | yes | business endpoint pending |
| 220 | `MACHINERY_QUEUE_OVERRIDE_REPORT_VIEW` | no | yes | business endpoint pending |
| 221 | `MACHINERY_ALLOCATION_REPORT_VIEW` | no | yes | business endpoint pending |
| 222 | `MACHINERY_OPERATION_REPORT_VIEW` | no | yes | business endpoint pending |
| 223 | `MACHINERY_UTILIZATION_REPORT_VIEW` | no | yes | business endpoint pending |
| 224 | `MACHINERY_IDLE_REPORT_VIEW` | no | yes | business endpoint pending |
| 225 | `MACHINERY_OPERATOR_USAGE_REPORT_VIEW` | no | yes | business endpoint pending |
| 226 | `MACHINERY_FUEL_REQUEST_REPORT_VIEW` | no | yes | business endpoint pending |
| 227 | `MACHINERY_FUEL_ISSUE_REPORT_VIEW` | no | yes | business endpoint pending |
| 228 | `MACHINERY_FUEL_CONSUMPTION_REPORT_VIEW` | no | yes | business endpoint pending |
| 229 | `MACHINERY_FUEL_VARIANCE_REPORT_VIEW` | no | yes | business endpoint pending |
| 230 | `MACHINERY_INSPECTION_REPORT_VIEW` | no | yes | business endpoint pending |
| 231 | `MACHINERY_BREAKDOWN_REPORT_VIEW` | no | yes | business endpoint pending |
| 232 | `MACHINERY_DOWNTIME_REPORT_VIEW` | no | yes | business endpoint pending |
| 233 | `MACHINERY_MAINTENANCE_REPORT_VIEW` | no | yes | business endpoint pending |
| 234 | `MACHINERY_MAINTENANCE_COST_REPORT_VIEW` | **yes** | **no** | business endpoint pending |
| 235 | `MACHINERY_SERVICE_DUE_REPORT_VIEW` | no | yes | business endpoint pending |
| 236 | `MACHINERY_SPARE_PART_USAGE_REPORT_VIEW` | no | yes | business endpoint pending |
| 237 | `MACHINERY_RENTAL_COST_REPORT_VIEW` | **yes** | **no** | business endpoint pending |
| 238 | `MACHINERY_RENTAL_UTILIZATION_REPORT_VIEW` | no | yes | business endpoint pending |
| 239 | `MACHINERY_OFFHIRE_REPORT_VIEW` | no | yes | business endpoint pending |
| 240 | `MACHINERY_TRANSFER_REPORT_VIEW` | no | yes | business endpoint pending |
| 241 | `MACHINERY_DOCUMENT_EXPIRY_REPORT_VIEW` | no | yes | business endpoint pending |
| 242 | `MACHINERY_QUALIFICATION_EXPIRY_REPORT_VIEW` | no | yes | business endpoint pending |
| 243 | `MACHINERY_REPORT_EXPORT` | no | **no** | business endpoint pending |
| **G19** | **Feedback, complaints, emergency response, and activity** | | | |
| 244 | `MACHINERY_FEEDBACK_SUBMIT` | no | yes | business endpoint pending |
| 245 | `MACHINERY_FEEDBACK_REVIEW` | no | yes | business endpoint pending |
| 246 | `MACHINERY_COMPLAINT_SUBMIT` | no | yes | business endpoint pending |
| 247 | `MACHINERY_COMPLAINT_VIEW` | no | yes | business endpoint pending |
| 248 | `MACHINERY_COMPLAINT_ASSIGN` | no | yes | business endpoint pending |
| 249 | `MACHINERY_COMPLAINT_RESPOND` | no | yes | business endpoint pending |
| 250 | `MACHINERY_COMPLAINT_ESCALATE` | no | yes | business endpoint pending |
| 251 | `MACHINERY_COMPLAINT_CLOSE` | no | yes | business endpoint pending |
| 252 | `MACHINERY_SOS_RAISE` | no | yes | business endpoint pending |
| 253 | `MACHINERY_SOS_ACKNOWLEDGE` | no | yes | business endpoint pending |
| 254 | `MACHINERY_SOS_RESPONSE_RECORD` | no | yes | business endpoint pending |
| 255 | `MACHINERY_SOS_RESOLVE` | no | yes | business endpoint pending |
| 256 | `MACHINERY_TASK_CREATE` | no | yes | business endpoint pending |
| 257 | `MACHINERY_TASK_ASSIGN` | no | yes | business endpoint pending |
| 258 | `MACHINERY_TASK_PROGRESS_UPDATE` | no | yes | business endpoint pending |
| 259 | `MACHINERY_TASK_COMPLETION_SUBMIT` | no | yes | business endpoint pending |
| 260 | `MACHINERY_TASK_COMPLETION_VERIFY` | no | **no** | business endpoint pending |
| 261 | `MACHINERY_ACTIVITY_VIEW` | no | yes | business endpoint pending |
| 262 | `MACHINERY_AUDIT_VIEW` | **yes** | **no** | business endpoint pending |
| **G20** | **Configuration and administrative operations** | | | |
| 263 | `MACHINERY_CATEGORY_CONFIGURE` | no | **no** | business endpoint pending |
| 264 | `MACHINERY_TECHNICAL_FIELDS_CONFIGURE` | no | **no** | business endpoint pending |
| 265 | `MACHINERY_OWNERSHIP_OPTIONS_CONFIGURE` | no | **no** | business endpoint pending |
| 266 | `MACHINERY_OPERATOR_QUALIFICATION_CONFIGURE` | no | **no** | business endpoint pending |
| 267 | `MACHINERY_INSPECTION_CHECKLIST_CONFIGURE` | no | **no** | business endpoint pending |
| 268 | `MACHINERY_INSPECTION_SCHEDULE_CONFIGURE` | no | **no** | business endpoint pending |
| 269 | `MACHINERY_MAINTENANCE_SCHEDULE_CONFIGURE` | no | **no** | business endpoint pending |
| 270 | `MACHINERY_BOOKING_RULES_CONFIGURE` | no | **no** | business endpoint pending |
| 271 | `MACHINERY_PRIORITY_RULES_CONFIGURE` | no | **no** | business endpoint pending |
| 272 | `MACHINERY_ALLOCATION_RULES_CONFIGURE` | no | **no** | business endpoint pending |
| 273 | `MACHINERY_OPERATION_RULES_CONFIGURE` | no | **no** | business endpoint pending |
| 274 | `MACHINERY_METER_RULES_CONFIGURE` | no | **no** | business endpoint pending |
| 275 | `MACHINERY_FUEL_RULES_CONFIGURE` | no | **no** | business endpoint pending |
| 276 | `MACHINERY_DOCUMENT_REQUIREMENTS_CONFIGURE` | no | **no** | business endpoint pending |
| 277 | `MACHINERY_NOTIFICATION_RULES_CONFIGURE` | no | **no** | business endpoint pending |
| 278 | `MACHINERY_ESCALATION_RULES_CONFIGURE` | no | **no** | business endpoint pending |
| 279 | `MACHINERY_WORKFLOW_CONFIGURE` | no | **no** | business endpoint pending |
| 280 | `MACHINERY_WORKFLOW_PUBLISH` | no | **no** | business endpoint pending |

## Evidence-based decisions (Phase 1 acceptance pass)

### `MACHINERY_RESPONSIBILITY_ASSIGN` — remains BUSINESS_ENDPOINT_PENDING, on semantics

The decision was re-examined against the platform's actual responsibility concepts
rather than the manifest label:

1. **The platform's department-head concept is generic org administration, not a
   machinery responsibility endpoint.** `headEmployeeId` is one optional field on
   `POST/PATCH /api/v1/departments(/:id)`, governed solely by `DEPARTMENT_CONFIGURE`
   (plus the `deptManage` company switch on delegated project/site paths). It is not
   operation-gated for any department category, Safety included.
2. **The bundle deliberately contains no org-administration operations.** Across all
   280 keys there is no `MACHINERY_DEPARTMENT_CREATE/UPDATE/CONFIGURE` — department
   administration stays with the platform permission model. If responsibility-assign
   meant department-head assignment, it would be the only org-administration key in
   the bundle, and enforcing it would gate one field of an update whose containing
   operation is itself ungated — architecturally incoherent.
3. **In the machinery domain, responsibility assignment is an asset/operations-level
   concept** (the person responsible for a machine, its running, or its custody).
   No machinery asset, allocation, or responsibility endpoint exists yet — those
   arrive with the asset-registration milestone. The manifest concurs:
   `apiPermission: null`, `endpointStatus: BUSINESS_ENDPOINT_PENDING`.

Therefore no enforcement is wired on `PATCH /departments/:id`: the equivalence fails
on semantics, not merely on the manifest label. If a future machinery-responsibility
endpoint lands (asset responsibility or site machinery-in-charge), this key maps to it.

### `MACHINERY_EMPLOYEE_OPERATION_ASSIGN` / `_REVOKE` — informational, not enforced inputs

The shared employee-operation endpoints are enforced by the platform gate:
`OPERATION_EMPLOYEE_ASSIGN` permission + `operationManage` delegation flag + boundary
checks + self-mutation prohibition. The machinery operation is never an input to that
decision — a machinery employee gains **no** role-management, company-owner, platform,
or Finance authority from the bundle. These two keys are informational assignments
consumed by inspection annotations (`effectiveOnlyWith`) and future machinery-scoped
administration tooling. Self-restoration remains prohibited universally: the bulk and
single mutation paths reject any self-targeting write regardless of which operations
the actor holds.

### `MACHINERY_EMPLOYEE_PROFILE_UPDATE` — informational, company-admin-only surface

`PATCH /api/v1/employees/:id` requires company-scope `EMPLOYEE_MANAGE`; no delegated
profile-edit path exists for PI/PD at all (platform gap). The key stays informational
and must not be presented as an implemented delegated capability.

### Read operations — enforcement added in the acceptance pass

`MACHINERY_DEPARTMENT_VIEW` / `MACHINERY_TEAM_VIEW` are now enforced on the scoped read
path (rows 1–2): scoped readers must effectively hold the operation AT the target
department; company-wide `DEPARTMENT_READ`/`EMPLOYEE_READ` holders use the exempt
administration path. See `docs/machinery/PHASE1-OPERATION-MATRIX.md` for the
regenerated per-key matrix.
