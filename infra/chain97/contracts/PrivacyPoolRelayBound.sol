// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.32;

/// @title PrivacyPoolRelayBound (0xbow PR #10 — INTL-06(a) Full ERC-5564 Announcement Binding)
/// @notice Self-contained deployment of 0xbow Privacy Pools v2 PrivacyPoolRelay patched with PR #10:
///   - `relayAndAnnounce` accepts either the legacy 128-byte `abi.encode(PayoutRouting)` form or
///     the 160-byte bound form `abi.encode(PayoutRouting, keccak256(abi.encode(announcement)))`.
///   - In the bound form, `schemeId`, `stealthAddress`, `ephemeralPubKey`, and `metadata` are all
///     cryptographically bound inside the Groth16 proof context (`TransactParams.data`), so neither a
///     malicious relayer nor a mempool front-runner can swap any announcement field without reverting
///     with `PrivacyPoolRelay_AnnouncementNotBound()`.
///   - `relay`, `registerAndRelay`, and `relayBatch` reject data longer than 128 bytes with
///     `PrivacyPoolRelay_AnnouncementRequired()`, stopping attackers from skipping the announcement.
///   - Zero ZK circuit, verifier, or PoolVault changes required.

interface IERC20Minimal {
  function transfer(address to, uint256 value) external returns (bool);
}

interface IERC5564Announcer {
  function announce(
    uint256 _schemeId,
    address _stealthAddress,
    bytes calldata _ephemeralPubKey,
    bytes calldata _metadata
  ) external;
}

interface IEntrypoint {
  struct AssetConfig {
    bool enabled;
    uint256 minAmount;
    uint256 vettingFeeBPS;
    uint256 maxRelayFee;
  }

  function assets(address _asset) external view returns (AssetConfig memory);
}

interface IKeystore {
  function nullifyingKeys(address _account) external view returns (uint256);
  function setAuthPolicyWithSig(
    address _account,
    uint256 _authDigest,
    uint256 _nullifyingKeyHash,
    uint256 _deadline,
    bytes calldata _signature
  ) external;
}

interface IPoolVault {
  struct TransactProof {
    uint256[2] pA;
    uint256[2][2] pB;
    uint256[2] pC;
    uint256[][] pubSignals;
  }

  struct TransactParams {
    address processor;
    bytes data;
  }

  struct NoteData {
    bytes32 hint;
    bytes data;
  }

  function rootHistorySize() external view returns (uint256);
  function keystore() external view returns (IKeystore);
  function transact(
    TransactProof calldata _proof,
    TransactParams calldata _params,
    NoteData[] calldata _noteData
  ) external;
}

contract PrivacyPoolRelayBound {
  address internal constant _NATIVE_ASSET = 0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE;
  uint256 internal constant _MAX_BATCH = 10;
  uint256 internal constant _PAYOUT_ROUTING_LENGTH = 128;
  uint256 internal constant _BOUND_PAYOUT_ROUTING_LENGTH = 160;

  struct PayoutRouting {
    address recipient;
    address feeRecipient;
    uint256 feeAmount;
    uint256 nativeGas;
  }

  struct Announcement {
    uint256 schemeId;
    address stealthAddress;
    bytes ephemeralPubKey;
    bytes metadata;
  }

  error PrivacyPoolRelay_ZeroPool();
  error PrivacyPoolRelay_ZeroEntrypoint();
  error PrivacyPoolRelay_ZeroAnnouncer();
  error PrivacyPoolRelay_RootHistoryTooSmall();
  error PrivacyPoolRelay_OnlyPoolCanSendETH();
  error PrivacyPoolRelay_ZeroWithdrawal();
  error PrivacyPoolRelay_ZeroRecipient();
  error PrivacyPoolRelay_NativeGasMismatch();
  error PrivacyPoolRelay_FeeExceedsMax();
  error PrivacyPoolRelay_FeeExceedsWithdrawal();
  error PrivacyPoolRelay_EmptyBatch();
  error PrivacyPoolRelay_BatchTooLarge();
  error PrivacyPoolRelay_BatchLengthMismatch();
  error PrivacyPoolRelay_InconsistentAsset();
  error PrivacyPoolRelay_InconsistentRecipient();
  error PrivacyPoolRelay_AnnouncementRecipientMismatch();
  error PrivacyPoolRelay_AnnouncementNotBound();
  error PrivacyPoolRelay_AnnouncementRequired();
  error ProofLib_TokenIdNotCanonical(uint256 _raw);
  error ETHTransferFailed();
  error TokenTransferFailed();

  event Relayed(
    address indexed _asset,
    address indexed _recipient,
    uint256 _recipientAmount,
    address indexed _feeRecipient,
    uint256 _fee,
    uint256 _gasFunding
  );

  event RelayedBatch(
    address indexed _asset,
    address indexed _recipient,
    uint256 _recipientAmount,
    address indexed _feeRecipient,
    uint256 _fee,
    uint256 _gasFunding,
    uint256 _count
  );

  IPoolVault public immutable POOL;
  IEntrypoint public immutable ENTRYPOINT;
  IERC5564Announcer public immutable ANNOUNCER;

  constructor(IPoolVault _pool, IEntrypoint _entrypoint, IERC5564Announcer _announcer) {
    require(address(_pool) != address(0), PrivacyPoolRelay_ZeroPool());
    require(address(_entrypoint) != address(0), PrivacyPoolRelay_ZeroEntrypoint());
    require(address(_announcer) != address(0), PrivacyPoolRelay_ZeroAnnouncer());
    require(_MAX_BATCH < _pool.rootHistorySize(), PrivacyPoolRelay_RootHistoryTooSmall());
    POOL = _pool;
    ENTRYPOINT = _entrypoint;
    ANNOUNCER = _announcer;
  }

  receive() external payable {
    require(msg.sender == address(POOL), PrivacyPoolRelay_OnlyPoolCanSendETH());
  }

  function MAX_BATCH() external pure returns (uint256) {
    return _MAX_BATCH;
  }

  function relay(
    IPoolVault.TransactProof calldata _proof,
    IPoolVault.TransactParams calldata _transactParams,
    IPoolVault.NoteData[] calldata _noteData
  ) external payable {
    _requirePlainPayout(_transactParams.data);
    _relay(_proof, _transactParams, _noteData);
  }

  function registerAndRelay(
    address _account,
    uint256 _authDigest,
    uint256 _nullifyingKeyHash,
    uint256 _deadline,
    bytes calldata _signature,
    IPoolVault.TransactProof calldata _proof,
    IPoolVault.TransactParams calldata _transactParams,
    IPoolVault.NoteData[] calldata _noteData
  ) external payable {
    _requirePlainPayout(_transactParams.data);
    IKeystore _keystore = POOL.keystore();
    if (_keystore.nullifyingKeys(_account) != _nullifyingKeyHash) {
      _keystore.setAuthPolicyWithSig({
        _account: _account,
        _authDigest: _authDigest,
        _nullifyingKeyHash: _nullifyingKeyHash,
        _deadline: _deadline,
        _signature: _signature
      });
    }
    _relay(_proof, _transactParams, _noteData);
  }

  function relayAndAnnounce(
    IPoolVault.TransactProof calldata _proof,
    IPoolVault.TransactParams calldata _transactParams,
    IPoolVault.NoteData[] calldata _noteData,
    Announcement calldata _announcement
  ) external payable {
    PayoutRouting memory _payout = abi.decode(_transactParams.data, (PayoutRouting));
    require(_announcement.stealthAddress == _payout.recipient, PrivacyPoolRelay_AnnouncementRecipientMismatch());

    uint256 _dataLength = _transactParams.data.length;
    if (_dataLength != _PAYOUT_ROUTING_LENGTH) {
      require(_dataLength == _BOUND_PAYOUT_ROUTING_LENGTH, PrivacyPoolRelay_AnnouncementRequired());
      (, bytes32 _announcementHash) = abi.decode(_transactParams.data, (PayoutRouting, bytes32));
      require(_announcementHash == keccak256(abi.encode(_announcement)), PrivacyPoolRelay_AnnouncementNotBound());
    }

    _relay(_proof, _transactParams, _noteData);
    ANNOUNCER.announce({
      _schemeId: _announcement.schemeId,
      _stealthAddress: _announcement.stealthAddress,
      _ephemeralPubKey: _announcement.ephemeralPubKey,
      _metadata: _announcement.metadata
    });
  }

  function relayBatch(
    IPoolVault.TransactProof[] calldata _proofs,
    IPoolVault.TransactParams[] calldata _transactParams,
    IPoolVault.NoteData[][] calldata _noteData
  ) external payable {
    uint256 _count = _proofs.length;
    require(_count != 0, PrivacyPoolRelay_EmptyBatch());
    require(_count <= _MAX_BATCH, PrivacyPoolRelay_BatchTooLarge());
    require(_transactParams.length == _count && _noteData.length == _count, PrivacyPoolRelay_BatchLengthMismatch());

    address _asset = _tokenIdOut(_proofs[0]);
    uint256 _maxRelayFee = ENTRYPOINT.assets(_asset).maxRelayFee;
    PayoutRouting memory _ref = abi.decode(_transactParams[0].data, (PayoutRouting));
    require(_ref.recipient != address(0), PrivacyPoolRelay_ZeroRecipient());

    uint256 _totalAmountOut;
    uint256 _totalFee;
    uint256 _totalNativeGas;

    for (uint256 _i; _i < _count; ++_i) {
      uint256 _amountOut = _proofs[_i].pubSignals[5][0];
      require(_amountOut > 0, PrivacyPoolRelay_ZeroWithdrawal());
      require(_tokenIdOut(_proofs[_i]) == _asset, PrivacyPoolRelay_InconsistentAsset());

      _requirePlainPayout(_transactParams[_i].data);

      PayoutRouting memory _payout = _i == 0 ? _ref : abi.decode(_transactParams[_i].data, (PayoutRouting));
      require(
        _payout.recipient == _ref.recipient && _payout.feeRecipient == _ref.feeRecipient,
        PrivacyPoolRelay_InconsistentRecipient()
      );
      require(_maxRelayFee == 0 || _payout.feeAmount <= _maxRelayFee, PrivacyPoolRelay_FeeExceedsMax());
      require(_amountOut >= _payout.feeAmount, PrivacyPoolRelay_FeeExceedsWithdrawal());

      _totalAmountOut += _amountOut;
      _totalFee += _payout.feeAmount;
      _totalNativeGas += _payout.nativeGas;

      POOL.transact(_proofs[_i], _transactParams[_i], _noteData[_i]);
    }

    require(msg.value == _totalNativeGas, PrivacyPoolRelay_NativeGasMismatch());

    address _feeRecipient = _ref.feeRecipient != address(0) ? _ref.feeRecipient : msg.sender;
    uint256 _recipientAmount = _totalAmountOut - _totalFee;

    _distribute(_asset, _ref.recipient, _recipientAmount, _feeRecipient, _totalFee, msg.value);

    emit RelayedBatch(_asset, _ref.recipient, _recipientAmount, _feeRecipient, _totalFee, msg.value, _count);
  }

  function _requirePlainPayout(bytes calldata _data) internal pure {
    require(_data.length <= _PAYOUT_ROUTING_LENGTH, PrivacyPoolRelay_AnnouncementRequired());
  }

  function _tokenIdOut(IPoolVault.TransactProof calldata _proof) internal pure returns (address) {
    uint256 _raw = _proof.pubSignals[6][0];
    require(_raw >> 160 == 0, ProofLib_TokenIdNotCanonical(_raw));
    return address(uint160(_raw));
  }

  function _relay(
    IPoolVault.TransactProof calldata _proof,
    IPoolVault.TransactParams calldata _transactParams,
    IPoolVault.NoteData[] calldata _noteData
  ) internal {
    // Public signal layout from upstream ProofLibV2:
    // pubSignals[5][0] = amountOut, pubSignals[6][0] = tokenIdOut (uint160 address)
    uint256 _withdrawnValue = _proof.pubSignals[5][0];
    require(_withdrawnValue > 0, PrivacyPoolRelay_ZeroWithdrawal());

    PayoutRouting memory _payout = abi.decode(_transactParams.data, (PayoutRouting));
    require(_payout.recipient != address(0), PrivacyPoolRelay_ZeroRecipient());
    require(msg.value == _payout.nativeGas, PrivacyPoolRelay_NativeGasMismatch());

    address _asset = _tokenIdOut(_proof);
    uint256 _maxRelayFee = ENTRYPOINT.assets(_asset).maxRelayFee;
    require(_maxRelayFee == 0 || _payout.feeAmount <= _maxRelayFee, PrivacyPoolRelay_FeeExceedsMax());
    require(_withdrawnValue >= _payout.feeAmount, PrivacyPoolRelay_FeeExceedsWithdrawal());

    address _feeRecipient = _payout.feeRecipient != address(0) ? _payout.feeRecipient : msg.sender;
    uint256 _recipientAmount = _withdrawnValue - _payout.feeAmount;

    POOL.transact(_proof, _transactParams, _noteData);
    _distribute(_asset, _payout.recipient, _recipientAmount, _feeRecipient, _payout.feeAmount, msg.value);

    emit Relayed(_asset, _payout.recipient, _recipientAmount, _feeRecipient, _payout.feeAmount, msg.value);
  }

  function _distribute(
    address _asset,
    address _recipient,
    uint256 _recipientAmount,
    address _feeRecipient,
    uint256 _feeAmount,
    uint256 _gasFunding
  ) internal {
    if (_asset == _NATIVE_ASSET) {
      _safeTransferETH(_recipient, _recipientAmount + _gasFunding);
      if (_feeAmount != 0) _safeTransferETH(_feeRecipient, _feeAmount);
    } else {
      _safeTransfer(_asset, _recipient, _recipientAmount);
      if (_feeAmount != 0) _safeTransfer(_asset, _feeRecipient, _feeAmount);
      if (_gasFunding > 0) _safeTransferETH(_recipient, _gasFunding);
    }
  }

  function _safeTransferETH(address _to, uint256 _amount) internal {
    (bool _ok,) = _to.call{value: _amount}('');
    require(_ok, ETHTransferFailed());
  }

  function _safeTransfer(address _token, address _to, uint256 _amount) internal {
    (bool _ok, bytes memory _ret) = _token.call(abi.encodeCall(IERC20Minimal.transfer, (_to, _amount)));
    require(_ok && (_ret.length == 0 || abi.decode(_ret, (bool))), TokenTransferFailed());
  }
}
