import { STAGED_CONFIGURATION_SOURCE_HASH } from "./configuration-consent-fallback";

/** Reviewed English source fingerprints. Source changes require translation review before updating. */
export const DE_AUTHORING_SOURCE_REVISION = "5a9416d74f532b65f78c0f19b89d221c6b2af6c2";
export const DE_AUTHORING_SOURCE_HASHES: Readonly<Record<string, string>> = {
  // Conversation source is the specialist-evidence chat candidate after ff9b085, recorded on its batch.
  conversation: "74f337bf67e5535d01204d3cc74776cadfc013420012271c70a4e07adc44d630",
  core: "8476f0a4138861b0b333d132799933037eda17dbd2d1ba4207b7cc4e0c9337d1",
  authentication: "f0d4cd1cdcf0283517e3a90abea9abdbc8528a76d9a15c10c7cad3ef84729dc8",
  "shared controls": "678278d00a51f6b4df582627cce0d38b176e65972d6ac578682f8e2e247d9de5",
  "setup screen": "565b0bcd89f346fd85f3b87d4e44716826a65bee54fd60eaa3b677c4d732a5ca",
  "services screen": "c769d10ab21c34754c6c4a6c57c3ee5f04881605b1dabc10030bca0e9122313d",
  "audit screen": "2c15a7061c169b3f2da7446d4280ff94cb6b5ce2e6cb56d156af72ab154f1aed",
  "analytics screen": "04eaafb940167093319015d367692b7ba088651ec8e791146edb646e5b74b724",
  // R21 billing source head 5804ec62b92d2a2d957a7b3fb536b7c5225ff128. The 54 reviewed German
  // messages are unchanged; the 126 messages R21 added are reviewed English fallback pending
  // translation and interface acceptance, so this fingerprint is not a German review record.
  "billing screen": "4029804ba0c38a8634c929f709181203b86f52e30fc803a55f87f76fd01a859d",
  "evidence screen": "2c7e9ccb48b02cd12911d0df6c31a96ec8ddfc6c558dfda3b3e14790d156c136",
  "plan screen": "2bbe51606245c7a6fa86d34f4c932c7ecb9ac0332b116270fff96c3c8e5175c4",
  "editor screen": "bff851f9eaddd19c817230f289aef4893072aef0e19545439e876e013b29d6f2",
  workflow: "1e9eeb70de2eb0a03fdfd3224f3643010b33cd658e7a4274934edb7ffd3cc6ec",
  collaboration: "66e659da6d8b879af77aef68c0bba3717cb793240da5ae2364a93212f16bd83f",
  knowledge: "1e4b4ca8d390967bb9420df4148f75cd81ba4516ed137e06496ba213a3652c59",
  technical: "831bbcf19632677d04149662a688ea6a5b10945498468ca2130cbaaed74a9c9f",
  measurements: "2080a1c30718c7f9c9a2c3f414305a52232950b304c200e271c0b6945f125cb8",
  // Shared with every staged locale; app-connection consent messages are reviewed English fallback
  // (./configuration-consent-fallback.ts), not a German review record.
  configuration: STAGED_CONFIGURATION_SOURCE_HASH,
  evidence: "1f9a2a7eea39cee7f70dfc8fa256ee24b64223a0743142ff8894fbde7cdbb2f5",
  links: "7b8c4cfd6fb08b518e7e0eb7fd53e767b72972a0048a75521eda0d4b9ebd40d7",
  outreach: "c2bfe98eb710f1587237c92b04696e6f9221e67def7d1080eb7ce08e3d1161b4",
  growth: "79460ac604f31155136687fbf43e146ccd11625f12316625da192cdb8188f136",
  commerce: "6cd0596e8ff09ae38f9decb763ab31a3fe2c311109c9b5f85edc9721d7058ff2",
  "public home": "c889ae5aba955ab85ae375e7f948949c380e65331fa4b8c743b9337c763d7ce7",
  "public beta": "56482357057b5a2078a2e2d77a1060842aac8ea507051ee06c1007c02372ccb3",
  "beta guide": "8c815e10a73590a6e2911d1b5618d5d545c15a47b3a75462ccaaae6faf33520d",
  "beta controls": "c4dcf4827cb49219199aab22d2969e33f643ade8a8c2c348bb899d61f3a08119",
  "public pricing": "8e7cecc9d6ca14af722fe8b4131d7982241e9e856335586f8d4e724469d0de60",
  "public studies": "ace563fb757a52abcd667e7e691d3e48024045a4e4f265e6949c66a828f5e8de",
  // P4 citation review candidate after bab861c8 (2026-09-26); English source in src/i18n/citation-review.ts.
  "citation review": "6320ed498d4ce0af5c43d77d46109f8e85cffeebb25d64f16d815eb2332beae4",
  // Owner authoring candidate after a392775c (2026-09-26); English source in src/i18n/citation-authoring.ts.
  "citation authoring": "cf1cdc304fd5d17b08fc433e94e5f52f8bded9930a9f42ff3a3e1c06d94904ec",
  // Forward workflow candidate after 64db7a4b with the Codex N1 corrections (2026-09-27/28); English source in
  // src/i18n/citation-forward.ts.
  "citation forward": "0f63877f470591d1bc4ddf6a4a858f9e5ea9de99ecdac33b93a8694a184a4fc7",
  // Change evidence candidate 20260928120000 (R/R1/R2, 2026-09-28); English source in src/i18n/citation-change.ts.
  "citation change": "576b6f207594745c1c3e082e0bba5d773318eb96241d4d5cf18187b680cdc2d5",
  // CG-01A first-use source after eb95d191; English source in src/i18n/first-use.ts. The batch is
  // reviewed English fallback pending translation (./first-use-fallback.ts), not a German review record.
  "first use": "5368dd8f7a5fa58cb47c1b78857ed1c14a051b32832cb86feccfe0a00c4829b2",
  // CG-02A task-continuity source after 881a422d; English source in src/i18n/task-continuity.ts. The batch is
  // reviewed English fallback pending translation (./task-continuity-fallback.ts), not a German review record.
  "task continuity": "fd3a25a34d308303f2ab3bbce390008a3b7440fa83e29a05507fe265b7fd66da",
  // CG-03A answer-coverage source after df7a891b; English source in src/i18n/answer-coverage.ts. The batch is
  // reviewed English fallback pending translation (./answer-coverage-fallback.ts), not a German review record.
  "answer coverage": "cc2e55ca0586c225e9b468cc135ca04f572772841a0a6583f32bb943c578efa3",
  // CG-03B panel-coverage source after 3734e2f5; English source in src/i18n/panel-coverage.ts. The batch is
  // reviewed English fallback pending translation (./panel-coverage-fallback.ts), not a German review record.
  "panel coverage": "a536a3fbc7a2464e33d375e12f6eda30507fcce6d261406c785427a933d4f435",
  // CG-03C manual-capture source after d8ac0559; English source in src/i18n/manual-capture.ts. The batch is
  // reviewed English fallback pending translation (./manual-capture-fallback.ts), not a German review record.
  "manual capture": "4730fb3fcc89e2d3581f2f505e99c6599cd6c746eadee5f34e0a4d04308afd9a",
  // Native Google+Bing intake source; English source in src/i18n/native-google-intake.ts. The batch is
  // reviewed English fallback pending translation (./native-intake-fallback.ts), not a German review
  // record. Covers the 120-key Google+Bing + native-review-binding English source.
  "native intake": "509f421f0153f618c42973ed2deb6ccbbc889ea9cb9566c31b3e741d72a9d8eb",
  // AI Evaluation access source after d6ec1a06; English source in src/i18n/ai-evaluation-access.ts. The batch
  // is reviewed English fallback pending translation (./ai-evaluation-access-fallback.ts), not a German review record.
  "ai evaluation access": "658ca0828e313ff7f58bf91632ea803209c77ec5a5263a9cfbe1911a25a228ce",
  "ChatGPT channel": "e119796bfa8d63e8f48a160500d0f204ff1596f965cc4583eef2ff1f3e323364",
  Workspace: "2496ea496e3ed42dbc946c9b1268662aaefebb706befdff4d6e44d7b95fe8a18",
};
