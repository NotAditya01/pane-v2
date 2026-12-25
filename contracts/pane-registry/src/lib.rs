#![no_std]

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, Address, BytesN, Env,
    String,
};

const MAX_URI_LEN: u32 = 256;
const MAX_ROTATION_DEPTH: u32 = 8;
const PERSISTENT_LIFETIME_THRESHOLD: u32 = 518_400;
const PERSISTENT_BUMP_AMOUNT: u32 = 6_312_000;

fn extend_persistent_ttl(env: &Env, key: &DataKey) {
    let max_ttl = env.storage().max_ttl();
    let bump = PERSISTENT_BUMP_AMOUNT.min(max_ttl);
    let threshold = PERSISTENT_LIFETIME_THRESHOLD.min(bump);
    env.storage().persistent().extend_ttl(key, threshold, bump);
}

fn extend_instance_ttl(env: &Env) {
    let max_ttl = env.storage().max_ttl();
    let bump = PERSISTENT_BUMP_AMOUNT.min(max_ttl);
    let threshold = PERSISTENT_LIFETIME_THRESHOLD.min(bump);
    env.storage().instance().extend_ttl(threshold, bump);
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Attestation {
    pub descriptor_sha256: BytesN<32>,
    pub uri: String,
    pub ledger: u32,
    pub revoked: bool,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DataKey {
    Attestation(BytesN<32>, Address),
    RevokedHash(Address, BytesN<32>),
    RotatedTo(Address),
    RotatedAt(Address),
    RotationDepth(Address),
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum RegistryError {
    InvalidUri = 1,
    AlreadyRevokedHash = 2,
    NotFound = 3,
    AlreadyRevoked = 4,
    SelfRotation = 5,
    AlreadyRotated = 6,
    RotationCycle = 7,
    NotActiveCurator = 8,
    MaxRotationDepth = 9,
}

#[contractevent(topics = ["register"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RegisterEvent {
    #[topic]
    pub wasm_hash: BytesN<32>,
    #[topic]
    pub curator: Address,
    pub descriptor_sha256: BytesN<32>,
    pub uri: String,
    pub ledger: u32,
}

#[contractevent(topics = ["revoke"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RevokeEvent {
    #[topic]
    pub wasm_hash: BytesN<32>,
    #[topic]
    pub curator: Address,
    pub descriptor_sha256: BytesN<32>,
    pub ledger: u32,
}

#[contractevent(topics = ["rotate_key"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RotateKeyEvent {
    #[topic]
    pub old_key: Address,
    #[topic]
    pub new_key: Address,
    pub ledger: u32,
}

#[contract]
pub struct PaneRegistry;

#[contractimpl]
impl PaneRegistry {
    pub fn register(
        env: Env,
        curator: Address,
        wasm_hash: BytesN<32>,
        descriptor_sha256: BytesN<32>,
        uri: String,
    ) -> Result<(), RegistryError> {
        curator.require_auth();

        if env
            .storage()
            .persistent()
            .has(&DataKey::RotatedTo(curator.clone()))
        {
            return Err(RegistryError::AlreadyRotated);
        }

        let uri_len = uri.len();
        if uri_len == 0 || uri_len > MAX_URI_LEN {
            return Err(RegistryError::InvalidUri);
        }

        let revoked_key = DataKey::RevokedHash(curator.clone(), descriptor_sha256.clone());
        if env
            .storage()
            .persistent()
            .get::<_, bool>(&revoked_key)
            .unwrap_or(false)
        {
            return Err(RegistryError::AlreadyRevokedHash);
        }

        let ledger = env.ledger().sequence();
        let attestation = Attestation {
            descriptor_sha256: descriptor_sha256.clone(),
            uri: uri.clone(),
            ledger,
            revoked: false,
        };

        let key = DataKey::Attestation(wasm_hash.clone(), curator.clone());
        let storage = env.storage().persistent();
        storage.set(&key, &attestation);
        extend_persistent_ttl(&env, &key);
        extend_instance_ttl(&env);

        RegisterEvent {
            wasm_hash,
            curator,
            descriptor_sha256,
            uri,
            ledger,
        }
        .publish(&env);

        Ok(())
    }

    pub fn revoke(
        env: Env,
        curator: Address,
        wasm_hash: BytesN<32>,
    ) -> Result<(), RegistryError> {
        curator.require_auth();
        if env
            .storage()
            .persistent()
            .has(&DataKey::RotatedTo(curator.clone()))
        {
            return Err(RegistryError::AlreadyRotated);
        }
        Self::revoke_internal(&env, curator, wasm_hash)
    }

    pub fn rotate_key(
        env: Env,
        old_key: Address,
        new_key: Address,
    ) -> Result<(), RegistryError> {
        if old_key == new_key {
            return Err(RegistryError::SelfRotation);
        }

        old_key.require_auth();
        new_key.require_auth();

        let storage = env.storage().persistent();
        let rot_key = DataKey::RotatedTo(old_key.clone());
        if storage.has(&rot_key) {
            return Err(RegistryError::AlreadyRotated);
        }

        // Enforce global chain depth <= MAX_ROTATION_DEPTH for both prepending and appending.
        let in_depth = storage
            .get::<_, u32>(&DataKey::RotationDepth(old_key.clone()))
            .unwrap_or(0);

        // Walk forward from new_key to reject cycles and compute downstream depth.
        let mut current = new_key.clone();
        let mut out_depth: u32 = 0;
        while let Some(next) = storage.get::<_, Address>(&DataKey::RotatedTo(current.clone())) {
            if next == old_key {
                return Err(RegistryError::RotationCycle);
            }
            out_depth += 1;
            if in_depth + 1 + out_depth > MAX_ROTATION_DEPTH {
                return Err(RegistryError::MaxRotationDepth);
            }
            current = next;
        }

        if in_depth + 1 + out_depth > MAX_ROTATION_DEPTH {
            return Err(RegistryError::MaxRotationDepth);
        }

        let ledger = env.ledger().sequence();
        storage.set(&rot_key, &new_key);
        extend_persistent_ttl(&env, &rot_key);

        let rot_at_key = DataKey::RotatedAt(old_key.clone());
        storage.set(&rot_at_key, &ledger);
        extend_persistent_ttl(&env, &rot_at_key);
        extend_instance_ttl(&env);

        // Propagate updated incoming ancestor depth along the forward chain (bounded <= 8 hops).
        let mut node = new_key.clone();
        let mut step: u32 = 1;
        loop {
            let depth_key = DataKey::RotationDepth(node.clone());
            let prev_depth = storage.get::<_, u32>(&depth_key).unwrap_or(0);
            let candidate = in_depth + step;
            if candidate > prev_depth {
                storage.set(&depth_key, &candidate);
                extend_persistent_ttl(&env, &depth_key);
            }
            match storage.get::<_, Address>(&DataKey::RotatedTo(node)) {
                Some(next) => {
                    node = next;
                    step += 1;
                }
                None => break,
            }
        }

        RotateKeyEvent {
            old_key,
            new_key,
            ledger,
        }
        .publish(&env);

        Ok(())
    }

    pub fn get_rotated_to(env: Env, curator: Address) -> Option<Address> {
        let key = DataKey::RotatedTo(curator);
        env.storage().persistent().get(&key)
    }

    pub fn get_rotation_ledger(env: Env, curator: Address) -> Option<u32> {
        let key = DataKey::RotatedAt(curator);
        env.storage().persistent().get(&key)
    }

    pub fn revoke_rotated(
        env: Env,
        original_curator: Address,
        caller: Address,
        wasm_hash: BytesN<32>,
    ) -> Result<(), RegistryError> {
        caller.require_auth();

        let storage = env.storage().persistent();
        let mut current = original_curator.clone();
        let mut hops: u32 = 0;
        while let Some(next) = storage.get::<_, Address>(&DataKey::RotatedTo(current.clone())) {
            hops += 1;
            if hops > MAX_ROTATION_DEPTH {
                return Err(RegistryError::MaxRotationDepth);
            }
            current = next;
        }

        if current != caller {
            return Err(RegistryError::NotActiveCurator);
        }

        Self::revoke_internal(&env, original_curator, wasm_hash)
    }

    pub fn bump_ttl(
        env: Env,
        wasm_hash: BytesN<32>,
        curator: Address,
    ) -> Result<(), RegistryError> {
        let key = DataKey::Attestation(wasm_hash, curator);
        if !env.storage().persistent().has(&key) {
            return Err(RegistryError::NotFound);
        }
        extend_persistent_ttl(&env, &key);
        extend_instance_ttl(&env);
        Ok(())
    }

    pub fn bump_revoked_ttl(
        env: Env,
        curator: Address,
        descriptor_sha256: BytesN<32>,
    ) -> Result<(), RegistryError> {
        let key = DataKey::RevokedHash(curator, descriptor_sha256);
        if !env.storage().persistent().has(&key) {
            return Err(RegistryError::NotFound);
        }
        extend_persistent_ttl(&env, &key);
        extend_instance_ttl(&env);
        Ok(())
    }

    pub fn bump_rotated_ttl(env: Env, curator: Address) -> Result<(), RegistryError> {
        let storage = env.storage().persistent();
        let mut found = false;

        let rot_to_key = DataKey::RotatedTo(curator.clone());
        if storage.has(&rot_to_key) {
            extend_persistent_ttl(&env, &rot_to_key);
            found = true;
        }

        let rot_at_key = DataKey::RotatedAt(curator.clone());
        if storage.has(&rot_at_key) {
            extend_persistent_ttl(&env, &rot_at_key);
            found = true;
        }

        let depth_key = DataKey::RotationDepth(curator);
        if storage.has(&depth_key) {
            extend_persistent_ttl(&env, &depth_key);
            found = true;
        }

        if !found {
            return Err(RegistryError::NotFound);
        }
        extend_instance_ttl(&env);
        Ok(())
    }

    pub fn get(env: Env, wasm_hash: BytesN<32>, curator: Address) -> Option<Attestation> {
        let key = DataKey::Attestation(wasm_hash, curator);
        env.storage().persistent().get(&key)
    }

    pub fn is_hash_revoked(env: Env, curator: Address, descriptor_sha256: BytesN<32>) -> bool {
        let key = DataKey::RevokedHash(curator, descriptor_sha256);
        env.storage().persistent().get(&key).unwrap_or(false)
    }

    fn revoke_internal(
        env: &Env,
        curator: Address,
        wasm_hash: BytesN<32>,
    ) -> Result<(), RegistryError> {
        let key = DataKey::Attestation(wasm_hash.clone(), curator.clone());
        let storage = env.storage().persistent();
        let mut attestation: Attestation = storage.get(&key).ok_or(RegistryError::NotFound)?;

        if attestation.revoked {
            return Err(RegistryError::AlreadyRevoked);
        }

        let ledger = env.ledger().sequence();
        attestation.revoked = true;
        attestation.ledger = ledger;
        storage.set(&key, &attestation);

        let revoked_key =
            DataKey::RevokedHash(curator.clone(), attestation.descriptor_sha256.clone());
        storage.set(&revoked_key, &true);

        extend_persistent_ttl(env, &key);
        extend_persistent_ttl(env, &revoked_key);
        extend_instance_ttl(env);

        RevokeEvent {
            wasm_hash,
            curator,
            descriptor_sha256: attestation.descriptor_sha256,
            ledger,
        }
        .publish(env);

        Ok(())
    }
}

#[cfg(test)]
mod test;
