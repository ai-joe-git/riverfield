"""Use LakonLab DWD with the native Director's low-memory segment pipeline."""

from comfy_api.latest import io

FinitePlan = io.Custom("MINIMAX_H3_FINITE_SEGMENT_PLAN")
LoopState = io.Custom("MINIMAX_H3_FINITE_LOOP_STATE")
NATIVE_SAMPLER = "MiniMaxH3FiniteSegmentVideoSampler"
NATIVE_ARCHIVE = "MiniMaxH3SegmentVideoArchive"
DWD_ARCHIVE = "RiverFieldH3DWDSegmentArchive"


def node(class_name):
    from nodes import NODE_CLASS_MAPPINGS

    try:
        return NODE_CLASS_MAPPINGS[class_name]
    except KeyError:
        raise RuntimeError(f"pi-H3 Director requires the {class_name} ComfyUI node.") from None


class RiverFieldH3DWDVideoSampler(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="RiverFieldH3DWDVideoSampler",
            display_name="Riverfield pi-H3 DWD Segment Sampler",
            category="Riverfield/Video",
            enable_expand=True,
            inputs=[
                io.Model.Input("model"),
                io.Clip.Input("clip"),
                io.Vae.Input("vae"),
                io.Vae.Input("audio_vae"),
                FinitePlan.Input("finite_plan"),
                io.Sampler.Input("sampler"),
                io.Sigmas.Input("sigmas"),
                io.Int.Input("seed", default=0, min=0, max=0xFFFFFFFFFFFFFFFF, control_after_generate=True),
                io.Boolean.Input("continue_audio_latent", default=True),
                io.Combo.Input("ref_image_size", options=["match", "max"], default="match"),
            ],
            outputs=[io.Latent.Output(), io.Video.Output(), io.Audio.Output(), io.String.Output()],
        )

    @classmethod
    def execute(cls, model, clip, vae, audio_vae, finite_plan, sampler, sigmas, seed,
                continue_audio_latent, ref_image_size="match"):
        result = node(NATIVE_SAMPLER).execute(
            model, clip, vae, audio_vae, finite_plan, sampler, sigmas, seed,
            continue_audio_latent, ref_image_size,
        )
        if not finite_plan.get("second_pass"):
            archives = [entry for entry in result.expand.values() if entry["class_type"] == NATIVE_ARCHIVE]
            if len(archives) != int(finite_plan["segment_count"]):
                raise RuntimeError("The installed MiniMax Director did not create the expected segment archives.")
            for entry in archives:
                entry["class_type"] = DWD_ARCHIVE
        return result


class RiverFieldH3DWDSegmentArchive(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id=DWD_ARCHIVE,
            category="Riverfield/Internal",
            is_dev_only=True,
            inputs=[
                FinitePlan.Input("finite_plan"),
                LoopState.Input("state"),
                io.Latent.Input("sampled_latent"),
                io.Vae.Input("vae"),
                io.Vae.Input("audio_vae"),
                io.Int.Input("iteration_index", force_input=True),
            ],
            outputs=[LoopState.Output()],
        )

    @classmethod
    def execute(cls, finite_plan, state, sampled_latent, vae, audio_vae, iteration_index):
        class DWDVideoDecoder:
            def decode(self, _video_latent):
                return node("DWD Decode")().decode(sampled_latent)[0]

        return node(NATIVE_ARCHIVE).execute(
            finite_plan, state, sampled_latent, DWDVideoDecoder(), audio_vae, iteration_index,
        )


NODE_CLASS_MAPPINGS = {
    "RiverFieldH3DWDVideoSampler": RiverFieldH3DWDVideoSampler,
    DWD_ARCHIVE: RiverFieldH3DWDSegmentArchive,
}
