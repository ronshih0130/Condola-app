# MGT-170 English drafts — pending Design approval (R3MO drafts, not runtime copy)

```ts
{
 postLeaseElectricity: 'Electricity not yet billed', electricityUnbilled: 'Unbilled',
 electricityPeriod: 'Electricity · {起}–{迄}', electricityCalculation: 'NT${金額} · {n} kWh × NT${單價}',
 electricityShared: 'Shared', electricityCategory: 'Electricity', electricityNote: '{起}–{迄}, {n} kWh', electricitySharedNote: '{起}–{迄}, shared',
 electricitySentLocked: 'Settlement sent. Choose Correct to add deductions.', electricityAdd: 'Deduct from security deposit',
 electricityAdded: 'Added to deductions', electricityDeducted: 'Deducted from security deposit',
}
```

The equivalent `deducted_from_deposit` English string lives in the runtime j32 lane (`src/i18n/lanes/brand-v3-j32.ts`) under that lane’s dev-drafted, unreviewed English-copy rule.
