# Admin Panel Guide: Contractor List & Detail View (Read-Only)

> **Base URL:** `http://localhost:3000/api/v1` (or your staging/production URL)  
> **Target Roles:** `COMPANY_OWNER`, `HO_ADMIN`, `FINANCE_MANAGER`, `FINANCE_STAFF`, `PROJECT_DIRECTOR`, `PROJECT_INCHARGE`  
> **Note:** Contractor onboarding & updates (`POST` / `PATCH`) are performed on **Mobile**; the Admin Panel is **display-only** for viewing contractor records.

---

## Common Headers
```http
Authorization: Bearer <accessToken>
x-company-id: <company-uuid>
Content-Type: application/json
```

---

## 1. Contractor List Screen

### API Call
```http
GET /api/v1/labour-contractors?status=ACTIVE&type=CONTRACTOR&siteId=<site-uuid>&limit=20&cursor=<last-id>
```

**Query Params (all optional):**
| Param | Type | Notes |
| :--- | :--- | :--- |
| `status` | `"ACTIVE"` \| `"INACTIVE"` | Filter by status |
| `type` | `"CONTRACTOR"` \| `"SUBCONTRACTOR"` | Filter by party type |
| `siteId` | UUID | Returns contractors assigned to `siteId` **plus** company-wide contractors (`siteIds: []`) |
| `cursor` | UUID | Pass `nextCursor` from the previous response for pagination |
| `limit` | Integer (`1..100`) | Page size (default `50`) |

### Response (`200 OK`)
```json
{
  "items": [
    {
      "id": "77777777-7777-4777-8777-777777777777",
      "companyId": "...",
      "code": "CON-01",
      "name": "Apex Civil Works",
      "type": "CONTRACTOR",
      "parentContractorId": null,
      "workOrderRef": "WO-2026-01",
      "contactName": "Ramesh",
      "contactPhone": "9876543210",
      "contactEmail": "apex@example.com",
      "address": "Plot 12, GIDC",
      "city": "Gandhinagar",
      "state": "Gujarat",
      "pincode": "382010",
      "gstNumber": "24AABCA1234A1Z5",
      "panNumber": "AABCA1234A",
      "tradeCategories": ["CIVIL", "MASONRY"],
      "projectId": "22222222-...",
      "siteIds": ["33333333-..."],
      "contractStartDate": "2026-01-01T00:00:00.000Z",
      "contractEndDate": "2026-12-31T00:00:00.000Z",
      "contractValue": "1500000.00",
      "approvedHeadcount": 50,
      "labourLicenceNo": "CLRA-GJ-99",
      "labourLicenceValidUntil": "2027-01-01T00:00:00.000Z",
      "pfCode": "PF-123",
      "esicCode": "ESIC-456",
      "wcPolicyNo": "WC-789",
      "wcPolicyValidUntil": "2027-01-01T00:00:00.000Z",
      "bankAccountName": "Apex Civil Works",
      "bankAccountNo": "123456789012",
      "bankIfscCode": "HDFC0001234",
      "bankName": "HDFC Bank",
      "paymentTermsDays": 30,
      "status": "ACTIVE",
      "version": 0,
      "createdAt": "2026-12-09T05:55:00.000Z",
      "updatedAt": "2026-12-09T05:55:00.000Z"
    }
  ],
  "nextCursor": null
}
```

### Recommended Table Columns & UI Badges
* **Code & Name:** `code` + `name` + `type` badge (`CONTRACTOR` / `SUBCONTRACTOR`)
* **Contact:** `contactName` / `contactPhone` / `city`
* **Trades:** `tradeCategories` chips (e.g. `CIVIL`, `MASONRY`)
* **Site Scope:** `"All Sites"` when `siteIds.length === 0`, otherwise `"${siteIds.length} site(s)"` (resolve names from your sites list)
* **Tax & Compliance:** `gstNumber` + expiry warning badge if `labourLicenceValidUntil` or `wcPolicyValidUntil` is expired or expiring within 30 days
* **Status & Action:** `ACTIVE` / `INACTIVE` badge + **View Details** button

---

## 2. Contractor Detail View (Read-Only)

### API Call
```http
GET /api/v1/labour-contractors/{id}
```

Display the response in 4 read-only cards:
1. **Business & Contact:** `code`, `name`, `type`, `parentContractorId` (if `SUBCONTRACTOR`), `contactName`, `contactPhone`, `contactEmail`, `address`, `city`, `state`, `pincode`, `gstNumber`, `panNumber`, `tradeCategories`
2. **Contract & Site Scope:** `workOrderRef`, `projectId`, `siteIds` (mapped to site names), `contractStartDate`, `contractEndDate`, `contractValue`, `approvedHeadcount`
3. **Statutory & Safety Compliance:** `labourLicenceNo`, `labourLicenceValidUntil`, `pfCode`, `esicCode`, `wcPolicyNo`, `wcPolicyValidUntil`
4. **Bank & Payment Details:** `bankAccountName`, `bankAccountNo`, `bankIfscCode`, `bankName`, `paymentTermsDays`
