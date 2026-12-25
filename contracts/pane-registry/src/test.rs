#![cfg(test)]
extern crate std;

use super::*;
use soroban_sdk::{
    testutils::{Address as _, AuthorizedFunction, AuthorizedInvocation, Ledger},
    Address, BytesN, Env, IntoVal, String, Symbol,
};

fn setup() -> (Env, PaneRegistryClient<'static>) {
    let env = Env::default();
    env.mock_all_auths();
    let contract_id = env.register(PaneRegistry, ());
    let client = PaneRegistryClient::new(&env, &contract_id);
    (env, client)
}

fn bytes32(env: &Env, byte: u8) -> BytesN<32> {
    BytesN::from_array(env, &[byte; 32])
}

#[test]
fn register_and_get_returns_active_attestation() {
    let (env, client) = setup();
    env.ledger().set_sequence_number(100);

    let curator = Address::generate(&env);
    let wasm_hash = bytes32(&env, 0x11);
    let desc_hash = bytes32(&env, 0x22);
    let uri = String::from_str(&env, "https://pane.dev/descriptors/aquarius.json");

    assert_eq!(client.get(&wasm_hash, &curator), None);
    assert!(!client.is_hash_revoked(&curator, &desc_hash));

    client.register(&curator, &wasm_hash, &desc_hash, &uri);

    let att = client.get(&wasm_hash, &curator).expect("attestation exists");
    assert_eq!(
        att,
        Attestation {
            descriptor_sha256: desc_hash.clone(),
            uri,
            ledger: 100,
            revoked: false,
        }
    );
    assert!(!client.is_hash_revoked(&curator, &desc_hash));
}

#[test]
fn uri_bounds_enforced() {
    let (env, client) = setup();
    let curator = Address::generate(&env);
    let wasm_hash = bytes32(&env, 0x11);
    let desc_hash = bytes32(&env, 0x22);

    let empty = String::from_str(&env, "");
    let res_empty = client.try_register(&curator, &wasm_hash, &desc_hash, &empty);
    assert_eq!(res_empty, Err(Ok(RegistryError::InvalidUri)));

    let too_long_bytes = [b'a'; 257];
    let too_long = String::from_bytes(&env, &too_long_bytes);
    let res_too_long = client.try_register(&curator, &wasm_hash, &desc_hash, &too_long);
    assert_eq!(res_too_long, Err(Ok(RegistryError::InvalidUri)));

    let max_valid_bytes = [b'b'; 256];
    let max_valid = String::from_bytes(&env, &max_valid_bytes);
    client.register(&curator, &wasm_hash, &desc_hash, &max_valid);

    let att = client.get(&wasm_hash, &curator).expect("attestation exists");
    assert_eq!(att.uri, max_valid);
}

#[test]
fn revoke_marks_revoked_updates_ledger_and_preserves_audit_trail() {
    let (env, client) = setup();
    env.ledger().set_sequence_number(50);

    let curator = Address::generate(&env);
    let wasm_hash = bytes32(&env, 0x33);
    let desc_hash = bytes32(&env, 0x44);
    let uri = String::from_str(&env, "https://pane.dev/descriptors/escrow.json");

    client.register(&curator, &wasm_hash, &desc_hash, &uri);

    env.ledger().set_sequence_number(75);
    client.revoke(&curator, &wasm_hash);

    let att = client.get(&wasm_hash, &curator).expect("attestation preserved");
    assert_eq!(
        att,
        Attestation {
            descriptor_sha256: desc_hash.clone(),
            uri,
            ledger: 75,
            revoked: true,
        }
    );
    assert!(client.is_hash_revoked(&curator, &desc_hash));
}

#[test]
fn revoked_hash_cannot_be_replayed_even_after_replacement() {
    let (env, client) = setup();
    let curator = Address::generate(&env);
    let wasm_hash = bytes32(&env, 0x55);
    let revoked_hash = bytes32(&env, 0x66);
    let replacement_hash = bytes32(&env, 0x77);
    let uri_v1 = String::from_str(&env, "https://pane.dev/descriptors/v1.json");
    let uri_v2 = String::from_str(&env, "https://pane.dev/descriptors/v2.json");

    client.register(&curator, &wasm_hash, &revoked_hash, &uri_v1);
    client.revoke(&curator, &wasm_hash);

    let direct_replay = client.try_register(&curator, &wasm_hash, &revoked_hash, &uri_v1);
    assert_eq!(direct_replay, Err(Ok(RegistryError::AlreadyRevokedHash)));

    client.register(&curator, &wasm_hash, &replacement_hash, &uri_v2);
    let replaced = client.get(&wasm_hash, &curator).expect("replacement exists");
    assert_eq!(replaced.descriptor_sha256, replacement_hash);
    assert!(!replaced.revoked);

    let post_replacement_replay =
        client.try_register(&curator, &wasm_hash, &revoked_hash, &uri_v1);
    assert_eq!(
        post_replacement_replay,
        Err(Ok(RegistryError::AlreadyRevokedHash))
    );
    assert!(client.is_hash_revoked(&curator, &revoked_hash));
}

#[test]
fn cross_curator_isolation() {
    let (env, client) = setup();
    let curator_a = Address::generate(&env);
    let curator_b = Address::generate(&env);
    let wasm_hash = bytes32(&env, 0x88);
    let shared_desc_hash = bytes32(&env, 0x99);
    let uri_a = String::from_str(&env, "https://curator-a.example/desc.json");
    let uri_b = String::from_str(&env, "https://curator-b.example/desc.json");

    client.register(&curator_a, &wasm_hash, &shared_desc_hash, &uri_a);
    client.revoke(&curator_a, &wasm_hash);

    client.register(&curator_b, &wasm_hash, &shared_desc_hash, &uri_b);

    let att_a = client.get(&wasm_hash, &curator_a).expect("curator A preserved");
    assert!(att_a.revoked);
    assert_eq!(att_a.uri, uri_a);
    assert!(client.is_hash_revoked(&curator_a, &shared_desc_hash));

    let att_b = client.get(&wasm_hash, &curator_b).expect("curator B active");
    assert!(!att_b.revoked);
    assert_eq!(att_b.uri, uri_b);
    assert_eq!(att_b.descriptor_sha256, shared_desc_hash);
    assert!(!client.is_hash_revoked(&curator_b, &shared_desc_hash));
}

#[test]
fn revoke_missing_or_already_revoked_errors() {
    let (env, client) = setup();
    let curator = Address::generate(&env);
    let wasm_hash = bytes32(&env, 0xaa);
    let desc_hash = bytes32(&env, 0xbb);
    let uri = String::from_str(&env, "https://pane.dev/descriptors/test.json");

    let missing = client.try_revoke(&curator, &wasm_hash);
    assert_eq!(missing, Err(Ok(RegistryError::NotFound)));

    client.register(&curator, &wasm_hash, &desc_hash, &uri);
    client.revoke(&curator, &wasm_hash);

    let second_revoke = client.try_revoke(&curator, &wasm_hash);
    assert_eq!(second_revoke, Err(Ok(RegistryError::AlreadyRevoked)));
}

#[test]
fn register_and_revoke_require_curator_auth() {
    let (env, client) = setup();
    let curator = Address::generate(&env);
    let wasm_hash = bytes32(&env, 0xcc);
    let desc_hash = bytes32(&env, 0xdd);
    let uri = String::from_str(&env, "https://pane.dev/descriptors/auth-check.json");

    client.register(&curator, &wasm_hash, &desc_hash, &uri);
    assert_eq!(
        env.auths(),
        std::vec![(
            curator.clone(),
            AuthorizedInvocation {
                function: AuthorizedFunction::Contract((
                    client.address.clone(),
                    Symbol::new(&env, "register"),
                    (
                        curator.clone(),
                        wasm_hash.clone(),
                        desc_hash.clone(),
                        uri.clone()
                    )
                        .into_val(&env),
                )),
                sub_invocations: std::vec![],
            },
        )]
    );

    client.revoke(&curator, &wasm_hash);
    assert_eq!(
        env.auths(),
        std::vec![(
            curator.clone(),
            AuthorizedInvocation {
                function: AuthorizedFunction::Contract((
                    client.address.clone(),
                    Symbol::new(&env, "revoke"),
                    (curator.clone(), wasm_hash.clone()).into_val(&env),
                )),
                sub_invocations: std::vec![],
            },
        )]
    );
}

#[test]
fn rotate_key_requires_dual_auth_and_stores_forward_pointer() {
    let (env, client) = setup();
    let old_key = Address::generate(&env);
    let new_key = Address::generate(&env);

    assert_eq!(client.get_rotated_to(&old_key), None);

    client.rotate_key(&old_key, &new_key);

    let expected_inv = AuthorizedInvocation {
        function: AuthorizedFunction::Contract((
            client.address.clone(),
            Symbol::new(&env, "rotate_key"),
            (old_key.clone(), new_key.clone()).into_val(&env),
        )),
        sub_invocations: std::vec![],
    };
    assert_eq!(
        env.auths(),
        std::vec![
            (old_key.clone(), expected_inv.clone()),
            (new_key.clone(), expected_inv),
        ]
    );

    assert_eq!(client.get_rotated_to(&old_key), Some(new_key.clone()));
    assert_eq!(client.get_rotated_to(&new_key), None);
}

#[test]
fn rotate_key_rejects_self_rotation_re_rotation_and_cycles() {
    let (env, client) = setup();
    let a = Address::generate(&env);
    let b = Address::generate(&env);
    let c = Address::generate(&env);

    // Self-rotation rejected
    assert_eq!(
        client.try_rotate_key(&a, &a),
        Err(Ok(RegistryError::SelfRotation))
    );

    // Valid rotation A -> B
    client.rotate_key(&a, &b);

    // Re-rotating A rejected
    assert_eq!(
        client.try_rotate_key(&a, &c),
        Err(Ok(RegistryError::AlreadyRotated))
    );

    // Direct 2-hop cycle B -> A rejected
    assert_eq!(
        client.try_rotate_key(&b, &a),
        Err(Ok(RegistryError::RotationCycle))
    );

    // Valid rotation B -> C, then 3-hop cycle C -> A rejected
    client.rotate_key(&b, &c);
    assert_eq!(
        client.try_rotate_key(&c, &a),
        Err(Ok(RegistryError::RotationCycle))
    );
}

#[test]
fn rotate_key_enforces_max_rotation_depth() {
    let (env, client) = setup();
    let mut keys = std::vec::Vec::new();
    for _ in 0..10 {
        keys.push(Address::generate(&env));
    }

    // Build an 8-hop chain: keys[1] -> keys[2] -> ... -> keys[9]
    for i in 1..9 {
        client.rotate_key(&keys[i], &keys[i + 1]);
    }

    // Prepending keys[0] -> keys[1] would create a 9-hop chain (> 8)
    assert_eq!(
        client.try_rotate_key(&keys[0], &keys[1]),
        Err(Ok(RegistryError::MaxRotationDepth))
    );
}

#[test]
fn revoke_rotated_walks_chain_and_enforces_active_terminal_curator() {
    let (env, client) = setup();
    env.ledger().set_sequence_number(10);

    let k0 = Address::generate(&env);
    let k1 = Address::generate(&env);
    let k2 = Address::generate(&env);
    let outsider = Address::generate(&env);
    let wasm_hash = bytes32(&env, 0x12);
    let desc_hash = bytes32(&env, 0x34);
    let uri = String::from_str(&env, "https://pane.dev/descriptors/rotated.json");

    client.register(&k0, &wasm_hash, &desc_hash, &uri);
    client.rotate_key(&k0, &k1);
    client.rotate_key(&k1, &k2);

    // Original key k0, intermediate key k1, and outsider cannot revoke_rotated
    assert_eq!(
        client.try_revoke_rotated(&k0, &k0, &wasm_hash),
        Err(Ok(RegistryError::NotActiveCurator))
    );
    assert_eq!(
        client.try_revoke_rotated(&k0, &k1, &wasm_hash),
        Err(Ok(RegistryError::NotActiveCurator))
    );
    assert_eq!(
        client.try_revoke_rotated(&k0, &outsider, &wasm_hash),
        Err(Ok(RegistryError::NotActiveCurator))
    );

    // Terminal active key k2 succeeds and requires k2 auth
    env.ledger().set_sequence_number(42);
    client.revoke_rotated(&k0, &k2, &wasm_hash);

    assert_eq!(
        env.auths(),
        std::vec![(
            k2.clone(),
            AuthorizedInvocation {
                function: AuthorizedFunction::Contract((
                    client.address.clone(),
                    Symbol::new(&env, "revoke_rotated"),
                    (k0.clone(), k2.clone(), wasm_hash.clone()).into_val(&env),
                )),
                sub_invocations: std::vec![],
            },
        )]
    );

    let att = client.get(&wasm_hash, &k0).expect("attestation preserved");
    assert!(att.revoked);
    assert_eq!(att.ledger, 42);
    assert!(client.is_hash_revoked(&k0, &desc_hash));

    // Second revoke_rotated returns AlreadyRevoked
    assert_eq!(
        client.try_revoke_rotated(&k0, &k2, &wasm_hash),
        Err(Ok(RegistryError::AlreadyRevoked))
    );

    // Missing attestation returns NotFound
    let other_wasm = bytes32(&env, 0x99);
    assert_eq!(
        client.try_revoke_rotated(&k0, &k2, &other_wasm),
        Err(Ok(RegistryError::NotFound))
    );
}

#[test]
fn permissionless_bump_ttl_and_bump_revoked_ttl() {
    let (env, client) = setup();
    let curator = Address::generate(&env);
    let wasm_hash = bytes32(&env, 0x56);
    let desc_hash = bytes32(&env, 0x78);
    let uri = String::from_str(&env, "https://pane.dev/descriptors/ttl.json");

    // Missing entries return NotFound
    assert_eq!(
        client.try_bump_ttl(&wasm_hash, &curator),
        Err(Ok(RegistryError::NotFound))
    );
    assert_eq!(
        client.try_bump_revoked_ttl(&curator, &desc_hash),
        Err(Ok(RegistryError::NotFound))
    );

    // Register attestation -> bump_ttl succeeds with zero auth required
    client.register(&curator, &wasm_hash, &desc_hash, &uri);
    client.bump_ttl(&wasm_hash, &curator);
    assert!(env.auths().is_empty());

    // RevokedHash still missing until revoked
    assert_eq!(
        client.try_bump_revoked_ttl(&curator, &desc_hash),
        Err(Ok(RegistryError::NotFound))
    );

    // Revoke -> bump_revoked_ttl succeeds with zero auth required
    client.revoke(&curator, &wasm_hash);
    client.bump_revoked_ttl(&curator, &desc_hash);
    assert!(env.auths().is_empty());
}

#[test]
fn permissionless_bump_rotated_ttl() {
    let (env, client) = setup();
    let old_key = Address::generate(&env);
    let new_key = Address::generate(&env);
    let unrelated_key = Address::generate(&env);

    // Unrelated key with no rotation entries returns NotFound
    assert_eq!(
        client.try_bump_rotated_ttl(&unrelated_key),
        Err(Ok(RegistryError::NotFound))
    );
    assert_eq!(
        client.try_bump_rotated_ttl(&old_key),
        Err(Ok(RegistryError::NotFound))
    );

    // After rotate_key, bump_rotated_ttl succeeds on old_key (RotatedTo + RotatedAt) with zero auth
    client.rotate_key(&old_key, &new_key);
    client.bump_rotated_ttl(&old_key);
    assert!(env.auths().is_empty());

    // Terminal active key (RotationDepth only) also succeeds with zero auth
    client.bump_rotated_ttl(&new_key);
    assert!(env.auths().is_empty());

    // Unrelated key still returns NotFound
    assert_eq!(
        client.try_bump_rotated_ttl(&unrelated_key),
        Err(Ok(RegistryError::NotFound))
    );
}

#[test]
fn revoke_blocked_on_rotated_old_key_while_revoke_rotated_succeeds() {
    let (env, client) = setup();
    let old_key = Address::generate(&env);
    let new_key = Address::generate(&env);
    let wasm_hash = bytes32(&env, 0xee);
    let desc_hash = bytes32(&env, 0xff);
    let uri = String::from_str(&env, "https://pane.dev/descriptors/old-key-blocked.json");

    client.register(&old_key, &wasm_hash, &desc_hash, &uri);
    client.rotate_key(&old_key, &new_key);

    // Direct revoke() by rotated old_key is blocked with AlreadyRotated
    assert_eq!(
        client.try_revoke(&old_key, &wasm_hash),
        Err(Ok(RegistryError::AlreadyRotated))
    );

    // Active terminal curator revokes via revoke_rotated()
    client.revoke_rotated(&old_key, &new_key, &wasm_hash);

    let att = client.get(&wasm_hash, &old_key).expect("attestation preserved");
    assert!(att.revoked);
    assert!(client.is_hash_revoked(&old_key, &desc_hash));
}

#[test]
fn register_blocked_on_rotated_old_key_and_records_rotation_ledger() {
    let (env, client) = setup();
    env.ledger().set_sequence_number(200);
    let old_key = Address::generate(&env);
    let new_key = Address::generate(&env);
    let wasm_hash = bytes32(&env, 0x1a);
    let desc_hash = bytes32(&env, 0x2b);
    let uri = String::from_str(&env, "https://pane.dev/descriptors/c1.json");

    assert_eq!(client.get_rotation_ledger(&old_key), None);
    client.rotate_key(&old_key, &new_key);
    assert_eq!(client.get_rotation_ledger(&old_key), Some(200));

    // Retired old_key cannot register new or replacement attestations
    assert_eq!(
        client.try_register(&old_key, &wasm_hash, &desc_hash, &uri),
        Err(Ok(RegistryError::AlreadyRotated))
    );

    // Active terminal new_key can register normally
    client.register(&new_key, &wasm_hash, &desc_hash, &uri);
    assert!(client.get(&wasm_hash, &new_key).is_some());
}

#[test]
fn rotate_key_blocks_appending_ninth_hop_and_allows_exact_eight_hops() {
    let (env, client) = setup();
    let mut keys = std::vec::Vec::new();
    for _ in 0..10 {
        keys.push(Address::generate(&env));
    }

    let wasm_hash = bytes32(&env, 0x3c);
    let desc_hash = bytes32(&env, 0x4d);
    let uri = String::from_str(&env, "https://pane.dev/descriptors/8hop.json");
    client.register(&keys[0], &wasm_hash, &desc_hash, &uri);

    // Build an exact 8-hop chain: keys[0] -> keys[1] -> ... -> keys[8]
    for i in 0..8 {
        client.rotate_key(&keys[i], &keys[i + 1]);
    }

    // Appending a 9th hop keys[8] -> keys[9] MUST fail with MaxRotationDepth
    assert_eq!(
        client.try_rotate_key(&keys[8], &keys[9]),
        Err(Ok(RegistryError::MaxRotationDepth))
    );

    // Joining two chains exceeding 8 hops also fails
    let mut chain_b = std::vec::Vec::new();
    for _ in 0..6 {
        chain_b.push(Address::generate(&env));
    }
    for i in 0..4 {
        client.rotate_key(&chain_b[i], &chain_b[i + 1]);
    }
    // chain_b has depth 4 at chain_b[4]; keys[4] has out_depth 4 -> 4 + 1 + 4 = 9 > 8
    assert_eq!(
        client.try_rotate_key(&chain_b[4], &keys[4]),
        Err(Ok(RegistryError::MaxRotationDepth))
    );

    // revoke_rotated works cleanly across the exact 8-hop chain
    client.revoke_rotated(&keys[0], &keys[8], &wasm_hash);
    let att = client.get(&wasm_hash, &keys[0]).expect("attestation exists");
    assert!(att.revoked);
    assert!(client.is_hash_revoked(&keys[0], &desc_hash));
}

#[test]
fn write_and_bump_entrypoints_extend_contract_instance_ttl() {
    use soroban_sdk::testutils::storage::Instance as _;

    let (env, client) = setup();
    let get_instance_ttl = |env: &Env, client: &PaneRegistryClient| -> u32 {
        env.as_contract(&client.address, || env.storage().instance().get_ttl())
    };
    let expected_bump = PERSISTENT_BUMP_AMOUNT.min(env.storage().max_ttl());

    let curator = Address::generate(&env);
    let new_curator = Address::generate(&env);
    let unknown_curator = Address::generate(&env);
    let wasm_hash = bytes32(&env, 0xa1);
    let desc_hash = bytes32(&env, 0xb2);
    let uri = String::from_str(&env, "https://pane.dev/descriptors/instance-ttl.json");

    // 1. register extends instance TTL
    env.ledger().set_sequence_number(100);
    client.register(&curator, &wasm_hash, &desc_hash, &uri);
    assert_eq!(get_instance_ttl(&env, &client), expected_bump);

    // 2. bump_ttl extends instance TTL (permissionless)
    env.ledger().set_sequence_number(100 + expected_bump - 10);
    assert_eq!(get_instance_ttl(&env, &client), 10);
    client.bump_ttl(&wasm_hash, &curator);
    assert!(env.auths().is_empty());
    assert_eq!(get_instance_ttl(&env, &client), expected_bump);

    // 3. revoke (via revoke_internal) extends instance TTL
    let seq_after_bump = env.ledger().sequence();
    env.ledger()
        .set_sequence_number(seq_after_bump + expected_bump - 10);
    assert_eq!(get_instance_ttl(&env, &client), 10);
    client.revoke(&curator, &wasm_hash);
    assert_eq!(get_instance_ttl(&env, &client), expected_bump);

    // 4. bump_revoked_ttl extends instance TTL (permissionless)
    let seq_after_revoke = env.ledger().sequence();
    env.ledger()
        .set_sequence_number(seq_after_revoke + expected_bump - 10);
    assert_eq!(get_instance_ttl(&env, &client), 10);
    client.bump_revoked_ttl(&curator, &desc_hash);
    assert!(env.auths().is_empty());
    assert_eq!(get_instance_ttl(&env, &client), expected_bump);

    // 5. rotate_key extends instance TTL
    let seq_after_rev_bump = env.ledger().sequence();
    env.ledger()
        .set_sequence_number(seq_after_rev_bump + expected_bump - 10);
    assert_eq!(get_instance_ttl(&env, &client), 10);
    client.rotate_key(&curator, &new_curator);
    assert_eq!(get_instance_ttl(&env, &client), expected_bump);

    // 6. bump_rotated_ttl extends instance TTL on known curator, and does NOT bump on NotFound
    let seq_after_rot = env.ledger().sequence();
    env.ledger()
        .set_sequence_number(seq_after_rot + expected_bump - 10);
    assert_eq!(get_instance_ttl(&env, &client), 10);
    assert_eq!(
        client.try_bump_rotated_ttl(&unknown_curator),
        Err(Ok(RegistryError::NotFound))
    );
    assert_eq!(get_instance_ttl(&env, &client), 10);

    client.bump_rotated_ttl(&curator);
    assert!(env.auths().is_empty());
    assert_eq!(get_instance_ttl(&env, &client), expected_bump);
}
