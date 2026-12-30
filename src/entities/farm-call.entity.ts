import { Column, Entity, Index, PrimaryGeneratedColumn } from "typeorm";

/** Farm fork: one row per phone call to the owner, for the daily limit and to read back what was reported. */
@Entity()
export class FarmCall {
  @PrimaryGeneratedColumn()
  id: number;

  @Column()
  channelId: number;

  /** The notification event it was about, or "test" */
  @Column({ type: "varchar" })
  event: string;

  @Column({ type: "varchar" })
  title: string;

  @Index("IDX_farm_call_at")
  @Column({ type: "datetime" })
  at: Date;

  /** Whether the call service took it on; null when it never answered, so the phone may have rung */
  @Column({ type: "boolean", nullable: true })
  accepted: boolean | null;

  /** The conversation at ElevenLabs, for its transcript */
  @Column({ type: "varchar", nullable: true })
  conversationId: string | null;

  @Column({ type: "varchar", nullable: true })
  error: string | null;
}
