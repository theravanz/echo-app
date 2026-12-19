"use client";

import { ProfileEditPanel } from "@/components/echo/app/profile-edit-panel";
import type { UserProfile } from "@/hooks/echo/types";
import { avatarMetaFromProfileRow } from "@/lib/avatar-service";

interface ProfileViewProps {
  user: UserProfile | null;
  onUpdateUser?: (patch: Record<string, any>) => void;
  onBack: () => void;
}

const ProfileView: React.FC<ProfileViewProps> = ({ user, onUpdateUser, onBack }) => {
  if (!user) return null;
  const meta = user.user_metadata ?? {};
  const avatarRow = {
    id: user.id,
    avatar_version: meta.avatar_version ?? user.avatar_version ?? null,
    avatar_media_id: meta.avatar_media_id ?? user.avatar_media_id ?? null,
    avatar_key_id: meta.avatar_key_id ?? user.avatar_key_id ?? null,
    avatar_format: meta.avatar_format ?? user.avatar_format ?? null,
    avatar_storage_path: meta.avatar_storage_path ?? user.avatar_storage_path ?? null,
    avatar_nonce: meta.avatar_nonce ?? user.avatar_nonce ?? null,
    avatar_mime: meta.avatar_mime ?? user.avatar_mime ?? null,
  };

  return (
    <ProfileEditPanel
    profile={{
      id: user.id,
      display_name: user.user_metadata?.display_name || "",
      username: user.user_metadata?.username || "",
      avatar_url: user.user_metadata?.avatar_url ?? null,
      avatar_color: user.user_metadata?.avatar_color ?? null,
      avatar_storage_path: user.user_metadata?.avatar_storage_path ?? null,
      avatar_nonce: user.user_metadata?.avatar_nonce ?? null,
      avatar_mime: user.user_metadata?.avatar_mime ?? null,
      avatar_version: avatarRow.avatar_version,
      avatar_media_id: avatarRow.avatar_media_id,
      avatar_key_id: avatarRow.avatar_key_id,
      avatar_format: avatarRow.avatar_format,
      avatar_media: user.avatar_media ?? meta.avatar_media ?? avatarMetaFromProfileRow(avatarRow),
      bio: user.user_metadata?.bio ?? null,
      background: user.user_metadata?.background ?? null,
      status_emoji: user.user_metadata?.status_emoji ?? null,
      birth_date: user.user_metadata?.birth_date ?? null,
      birth_date_hide_year: user.user_metadata?.birth_date_hide_year ?? false,
      activity_type: user.user_metadata?.activity_type ?? null,
      activity_title: user.user_metadata?.activity_title ?? null,
      activity_subtitle: user.user_metadata?.activity_subtitle ?? null,
      activity_cover_url: user.user_metadata?.activity_cover_url ?? null,
      activity_cover_path: user.user_metadata?.activity_cover_path ?? null,
      activity_cover_nonce: user.user_metadata?.activity_cover_nonce ?? null,
      activity_file_url: user.user_metadata?.activity_file_url ?? null,
      activity_gradient: user.user_metadata?.activity_gradient ?? null,
      share_listening_activity: user.user_metadata?.share_listening_activity ?? false,
      channel_id: user.user_metadata?.channel_id ?? null,
      channel_name: user.user_metadata?.channel_name ?? null,
      channel_username: user.user_metadata?.channel_username ?? null,
    }}
    onClose={onBack}
    onSaved={(patch) => {
      onUpdateUser?.({
        ...patch,
        user_metadata: { ...user.user_metadata, ...patch },
      });
    }}
  />
);
};

export default ProfileView;
