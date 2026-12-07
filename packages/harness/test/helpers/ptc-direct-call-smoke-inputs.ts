/**
 * Arguments of the 10 direct calls of hidden run_code children in a GDPval63 PTC smoke run
 * (two sessions), byte for byte as the model gateway returned them. A hidden tool is not
 * declared in the request, so the gateway sent numbers as strings and arrays as
 * `{"item": [...]}`.
 */
export interface PtcDirectCallSmokeInput {
  readonly session: string;
  readonly tool: 'read' | 'todowrite';
  readonly input: Record<string, unknown>;
}

export const PTC_DIRECT_CALL_SMOKE_INPUTS: readonly PtcDirectCallSmokeInput[] = [
  {
    "session": "gdpval63-on-r0",
    "tool": "read",
    "input": {
      "path": "/tmp/pi-bash-19ed77240ac9fa6c.log",
      "offset": "1",
      "limit": "200"
    }
  },
  {
    "session": "gdpval63-on-r0",
    "tool": "todowrite",
    "input": {
      "todos": {
        "item": [
          {
            "content": "Extract and verify all client source documents (15 PDFs)",
            "status": "completed",
            "priority": "high"
          },
          {
            "content": "Download official 2024 IRS forms (1040 + required schedules/forms)",
            "status": "in_progress",
            "priority": "high"
          },
          {
            "content": "Compute income, adjustments, AGI, tax, credits and balance due",
            "status": "pending",
            "priority": "high"
          },
          {
            "content": "Fill 1040, Sch 1/2/A/B/D, 8949, 1116, 2441, 8330, 8812, 8889",
            "status": "pending",
            "priority": "high"
          },
          {
            "content": "Assemble into deliverable PDF and verify output renders correctly",
            "status": "pending",
            "priority": "high"
          },
          {
            "content": "Prepare review memo with judgment calls and open items",
            "status": "pending",
            "priority": "medium"
          }
        ]
      }
    }
  },
  {
    "session": "gdpval63-on-r0",
    "tool": "todowrite",
    "input": {
      "todos": {
        "item": [
          {
            "content": "Extract and verify all client source documents (15 PDFs)",
            "status": "completed",
            "priority": "high"
          },
          {
            "content": "Download official 2024 IRS forms (1040 + required schedules/forms)",
            "status": "in_progress",
            "priority": "high"
          },
          {
            "content": "Compute income, adjustments, AGI, tax, credits and balance due",
            "status": "pending",
            "priority": "high"
          },
          {
            "content": "Fill 1040, Sch 1/2/A/B/D, 8949, 1116, 2441, 8330, 8812, 8889",
            "status": "pending",
            "priority": "high"
          },
          {
            "content": "Assemble into deliverable PDF and verify output renders correctly",
            "status": "pending",
            "priority": "high"
          },
          {
            "content": "Prepare review memo with judgment calls and open items",
            "status": "pending",
            "priority": "medium"
          }
        ]
      }
    }
  },
  {
    "session": "gdpval63-on-r0",
    "tool": "todowrite",
    "input": {
      "todos": {
        "item": [
          {
            "content": "Extract and verify all client source documents (15 PDFs)",
            "status": "completed",
            "priority": "high"
          },
          {
            "content": "Download official 2024 IRS forms (1040 + required schedules/forms)",
            "status": "in_progress",
            "priority": "high"
          },
          {
            "content": "Compute income, adjustments, AGI, tax, credits and balance due",
            "status": "pending",
            "priority": "high"
          },
          {
            "content": "Fill 1040, Sch 1/2/A/B/D, 8949, 1116, 2441, 8330, 8812, 8889",
            "status": "pending",
            "priority": "high"
          },
          {
            "content": "Assemble into deliverable PDF and verify output renders correctly",
            "status": "pending",
            "priority": "high"
          },
          {
            "content": "Prepare review memo with judgment calls and open items",
            "status": "pending",
            "priority": "medium"
          }
        ]
      }
    }
  },
  {
    "session": "gdpval63-on-r1",
    "tool": "read",
    "input": {
      "path": "/tmp/work/348fbbd9e92703b1df1a72dd4ab269d5/Aurisic_Final_TB_4-25-1.txt"
    }
  },
  {
    "session": "gdpval63-on-r1",
    "tool": "read",
    "input": {
      "path": "/tmp/dump/MARCH__10_ Legal Audit Expense _6200.txt"
    }
  },
  {
    "session": "gdpval63-on-r1",
    "tool": "read",
    "input": {
      "path": "/tmp/dump/Legal_Dump-1.txt"
    }
  },
  {
    "session": "gdpval63-on-r1",
    "tool": "read",
    "input": {
      "path": "/tmp/dump/PPD1250-1.txt"
    }
  },
  {
    "session": "gdpval63-on-r1",
    "tool": "todowrite",
    "input": {
      "todos": {
        "item": [
          {
            "content": "Parse April TB and build Tab 3a (TB convert 4-30-25)",
            "status": "in_progress",
            "priority": "high"
          },
          {
            "content": "Build Tabs 4-6 (Cash Availability, Bank recon, Funding Sources)",
            "status": "pending",
            "priority": "high"
          },
          {
            "content": "Build Tabs 7-8 (PPD Expenses #1250, PPD Insurance #1251) with live formulas + GL tie-out",
            "status": "pending",
            "priority": "high"
          },
          {
            "content": "Build Tabs 9-11b (Prof Fees, Legal, Interest I & II)",
            "status": "pending",
            "priority": "high"
          },
          {
            "content": "Build Tabs 12-15 (AP Trade, AR Accruals, Payroll, Rebates)",
            "status": "pending",
            "priority": "high"
          },
          {
            "content": "Add new Tabs 16-18 (Bonus #2401, Misc #2410, Uninvoiced #2011)",
            "status": "pending",
            "priority": "high"
          },
          {
            "content": "Build Tab 19 Prep Notes / Flag register and Tab 0 TOC",
            "status": "pending",
            "priority": "high"
          },
          {
            "content": "Recalculate, verify all tie-outs, save to /tmp/outputs/",
            "status": "pending",
            "priority": "high"
          }
        ]
      }
    }
  },
  {
    "session": "gdpval63-on-r1",
    "tool": "todowrite",
    "input": {
      "todos": {
        "item": [
          {
            "priority": "high",
            "content": "Parse April TB and build Tab 3a (TB convert 4-30-25)",
            "status": "in_progress"
          },
          {
            "priority": "high",
            "content": "Build Tabs 4-6 (Cash Availability, Bank recon, Funding Sources)",
            "status": "pending"
          },
          {
            "priority": "high",
            "content": "Build Tabs 7-8 (PPD Expenses #1250, PPD Insurance #1251) with live formulas + GL tie-out",
            "status": "pending"
          },
          {
            "priority": "high",
            "content": "Build Tabs 9-11b (Prof Fees, Legal, Interest I & II)",
            "status": "pending"
          },
          {
            "priority": "high",
            "content": "Build Tabs 12-15 (AP Trade, AR Accruals, Payroll, Rebates)",
            "status": "pending"
          },
          {
            "priority": "high",
            "content": "Add new Tabs 16-18 (Bonus #2401, Misc #2410, Uninvoiced #2011)",
            "status": "pending"
          },
          {
            "priority": "high",
            "content": "Build Tab 19 Prep Notes / Flag register and Tab 0 TOC",
            "status": "pending"
          },
          {
            "priority": "high",
            "content": "Recalculate, verify all tie-outs, save to /tmp/outputs/",
            "status": "pending"
          }
        ]
      }
    }
  }
];
